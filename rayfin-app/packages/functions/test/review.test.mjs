import { after, afterEach, beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { testStore, userToken } from './helpers/store.mjs';
import { rmSync } from 'node:fs';
import { resourceDir } from '../dist/resources.js';
import { laneOf } from '../dist/session.js';
import { ownerId, readArtifact, writeArtifact } from '../dist/store.js';
import { hostedState, foundryStatus, itemDetails, loadSnapshot, prepareReview, runReviewItems, reviewState, saveReviewFindings, setReviewScope, STEP_TIMED_OUT, summarizeReview, reviewReport, previewReviewFix } from '../dist/review.js';
import { sealVerdicts } from '../dist/verdicts.js';
import { CAPACITY_LIMIT_TEXT } from '../dist/core/capacity.js';
import { definitionPolling } from '../dist/fabricItems.js';
import { setItemSignoff } from '../dist/remediation.js';
import { checklist } from '../dist/runs.js';
import { improveState } from '../dist/improve.js';

const originalFetch = globalThis.fetch;
const token = userToken();
const url = 'https://app.powerbi.com/groups/00000000-0000-0000-0000-000000000001/modeling/00000000-0000-0000-0000-000000000002';
const modelText = 'table A\n\tcolumn ID\n\t\tdataType: int64\n\t\tsummarizeBy: sum\n';
const tool = (name, args) => ({ type: 'function_call', name, call_id: name, arguments: JSON.stringify(args) });
const verdict = (id, status = 'warn') => tool('record_item_result', {
  item_id: id, status, headline: `Finding ${id}`, evidence: '- **Column:** A[ID]',
  recommendation: '- Use none for ID summarization.', fixable: status === 'warn',
});
const cases = Array.from({ length: 8 }, (_, index) => ({ id: `q${index + 1}`, question: `Question ${index + 1}`, query: `EVALUATE ROW("value", ${index + 1})` }));
let output;
let requests;
let modelAccess;
/** What the Power BI query service answers to every query; a service that is not told to refuse answers nothing the tests need. */
let queryRefusal;
/** What Power BI's export of the verified answers returns; undefined means that Power BI refuses it. */
let verifiedExport;
/** When set, the Power BI MCP refuses every request until that moment (in milliseconds), the way Power BI blocks a caller that asks too often. */
let mcpBlockedUntil;
const blockedWords = (moment) => {
  const date = new Date(moment);
  const hours = date.getUTCHours();
  return `${date.getUTCMonth() + 1}/${date.getUTCDate()}/${date.getUTCFullYear()} ${hours % 12 || 12}:${String(date.getUTCMinutes()).padStart(2, '0')}:${String(date.getUTCSeconds()).padStart(2, '0')} ${hours < 12 ? 'AM' : 'PM'}`;
};
const lastPrompt = () => JSON.parse(requests.filter(({ target, init }) => target.includes('/responses?') && typeof JSON.parse(init.body).input === 'string').at(-1).init.body).input;
/** The Power BI MCP of the query service, as far as the app uses it: it connects to the model and refuses every query with `queryRefusal`. */
function queryService(init) {
  const reply = (result, id) => new Response(JSON.stringify({ jsonrpc: '2.0', id, result }), { headers: { 'Content-Type': 'application/json' } });
  if (init.method === 'GET') return new Response(null, { status: 405 });
  if (mcpBlockedUntil && Date.now() < mcpBlockedUntil) {
    return new Response(JSON.stringify({ error: { code: -32002, message: `Request is blocked by the upstream service until: ${blockedWords(mcpBlockedUntil)} (UTC)`, data: { errorCode: 'RequestBlocked' } }, jsonrpc: '2.0', id: 0 }), { status: 429 });
  }
  const body = JSON.parse(init.body);
  if (String(body.method).startsWith('notifications/')) return new Response(null, { status: 202 });
  if (body.method === 'initialize') return reply({ protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'test', version: '1' } }, body.id);
  const { name } = body.params;
  if (name === 'model_operations') {
    // The export of the verified answers is the export itself, not wrapped like the other operations; without `verifiedExport` Power BI refuses it.
    const text = verifiedExport ?? JSON.stringify({ message: 'The export of the verified answers is not available in this test.' });
    return reply({ content: [{ type: 'text', text }], isError: verifiedExport === undefined }, body.id);
  }
  const failed = name === 'dax_query_operations';
  const data = name === 'connection_operations' ? { connectionName: 'pinned' } : name === 'database_operations' ? [{ id: url.split('/').at(-1), name: 'Test model' }] : {};
  return reply({ content: [{ type: 'text', text: JSON.stringify({ message: failed ? queryRefusal : 'OK', data }) }], isError: failed }, body.id);
}
beforeEach(() => {
  output = [];
  requests = [];
  modelAccess = 200;
  queryRefusal = 'DAX query execution failed: Query (1, 2) The syntax is incorrect.';
  verifiedExport = undefined;
  mcpBlockedUntil = undefined;
  globalThis.fetch = async (target, init = {}) => {
    requests.push({ target: String(target), init });
    const json = (body) => new Response(JSON.stringify(body));
    if (String(target).includes('api.powerbi.com')) return new Response(modelAccess === 200 ? '{}' : null, { status: modelAccess });
    if (String(target).includes('/mcp/powerbi/authoring')) return queryService(init);
    if (String(target).includes('login.microsoftonline.com')) return json({ access_token: 'test-token', expires_in: 3600 });
    if (String(target).includes('/conversations?')) return json({ id: `conversation-${requests.length}` });
    if (String(target).includes('/responses?')) {
      const request = JSON.parse(init.body);
      return json({ status: 'completed', id: 'response', output: typeof request.input === 'string' ? output : [] });
    }
    if (String(target).includes('/agents?')) return json({ data: [] });
    if (String(target).endsWith('/getDefinition?format=TMDL')) {
      return json({ definition: { parts: [{ path: 'definition/tables/A.tmdl', payloadType: 'InlineBase64', payload: Buffer.from(modelText).toString('base64') }] } });
    }
    if (String(target).includes('/semanticModels/')) return json({ id: url.split('/').at(-1), displayName: 'Test model' });
    if (String(target).includes('/workspaces/')) return json({ displayName: 'Test workspace' });
    throw new Error(`Unexpected request: ${target}`);
  };
});
afterEach(() => { globalThis.fetch = originalFetch; });
after(() => rmSync(resourceDir(), { recursive: true, force: true }));

test('normalizes managed-hosting user IDs and refuses invalid authenticated subjects', () => {
  const { ctx, owner } = testStore();
  assert.equal(ownerId(ctx), owner);
  assert.throws(() => ownerId({ ...ctx, accessToken: 'invalid' }));
  assert.throws(() => ownerId({ ...ctx, accessToken: `x.${Buffer.from('{}').toString('base64url')}.x` }), /valid user subject/);
});

test('artifacts preserve chunk order and paging and refuse incomplete content', async () => {
  const { ctx, rows } = testStore();
  const content = 'A'.repeat(405_000);
  await writeArtifact(ctx, 'reference', 'test-artifact', content);
  assert.equal(await readArtifact(ctx, 'reference', 'test-artifact'), content);
  assert.equal(rows.AgentArtifact.length, 102);
  rows.AgentArtifact.splice(0, 1);
  await assert.rejects(readArtifact(ctx, 'reference', 'test-artifact'), /incomplete/);
});

test('a missing Foundry secret is a health failure without hiding the saved app state', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { ctx } = testStore();
  ctx.Secrets = {};
  const state = JSON.parse(await hostedState(ctx));
  assert.equal(state.sections.length, checklist().length, 'every section of the checklist, the Data Agent ones included');
  const health = JSON.parse(await foundryStatus(ctx));
  assert.equal(health.ready, false);
  assert.match(health.message, /FOUNDRY_MODEL_DEPLOYMENT.*missing/);
});

test('the app is only offered a last review that this account can continue', async () => {
  const { ctx, rows } = testStore();
  assert.equal(JSON.parse(await hostedState(ctx)).run, null);
  assert.deepEqual(JSON.parse(await hostedState(ctx)).earlier, [], 'no review, none to offer');

  // A review from before per-user sign-in records no account, so it can never be continued and must not look loaded.
  rows.ReviewRun.push({
    id: 'legacy', owner_id: 'test-owner', modelUrl: url, dataAgentUrl: '', agentModel: 'test-deployment',
    displayName: 'Old model', status: 'ready', createdAt: new Date('2020-01-01T00:00:00Z'),
  });
  assert.equal(JSON.parse(await hostedState(ctx)).run, null);

  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  const offered = JSON.parse(await hostedState(ctx)).run;
  assert.equal(offered.id, run.id);
  assert.equal(offered.displayName, 'Test model');
  assert.equal(offered.status, 'ready');
  assert.ok(!Number.isNaN(new Date(offered.createdAt).getTime()), 'the app shows when the review was started');

  const stored = rows.ReviewRun.find((row) => row.id === run.id);
  for (const status of ['preparing', 'error']) {
    stored.status = status;
    assert.equal(JSON.parse(await hostedState(ctx)).run, null, `a ${status} review is not offered`);
  }
  for (const status of ['partial', 'complete']) {
    stored.status = status;
    assert.equal(JSON.parse(await hostedState(ctx)).run.status, status);
  }
});

test('the app also offers the newest review of every other model that has results, and only the ones this account can continue', async () => {
  const { ctx, rows } = testStore();
  const urlOf = (digit) => `https://app.powerbi.com/groups/00000000-0000-0000-0000-000000000001/modeling/00000000-0000-0000-0000-00000000000${digit}`;
  const start = async (digit, status, minute) => {
    const { run } = JSON.parse(await prepareReview(ctx, urlOf(digit), '', token));
    Object.assign(rows.ReviewRun.find((row) => row.id === run.id), { status, createdAt: new Date(`2026-11-20T10:${minute}:00Z`) });
    return run.id;
  };
  const olderOfB = await start(3, 'complete', '00');
  const a = await start(2, 'complete', '01');
  const b = await start(3, 'partial', '02');
  const c = await start(4, 'ready', '03');
  const earlier = async () => JSON.parse(await hostedState(ctx)).earlier.map((entry) => entry.id);

  // The last review is offered as before; the others are the newest of each other model that has results (a review nothing was checked in is not one).
  assert.equal(JSON.parse(await hostedState(ctx)).run.id, c);
  assert.deepEqual(await earlier(), [b, a], 'one review for each other model, newest first, and not the older review of the model that has a newer one');
  const [first] = JSON.parse(await hostedState(ctx)).earlier;
  assert.deepEqual(Object.keys(first).sort(), ['agentModel', 'createdAt', 'dataAgentUrl', 'displayName', 'id', 'modelUrl', 'status']);
  assert.equal(first.modelUrl, urlOf(3));
  assert.notEqual(olderOfB, b);

  // The model of the last review is not offered twice, and an address written another way is still the same model.
  const again = await start(2, 'complete', '04');
  const state = JSON.parse(await hostedState(ctx));
  assert.equal(state.run.id, again);
  assert.deepEqual(state.earlier.map((entry) => entry.id), [b], 'the review of the model that is offered as the last one is not offered again');
  rows.ReviewRun.find((row) => row.id === a).modelUrl = urlOf(2).replace('app.powerbi.com', 'app.fabric.microsoft.com').replace('/modeling/', '/semanticmodels/');
  assert.deepEqual(await earlier(), [b]);

  // A review from before per-user sign-in cannot be continued, so it is never offered, and it hides nothing behind it.
  rows.ReviewRun.push({ id: 'legacy', owner_id: 'test-owner', modelUrl: urlOf(5), dataAgentUrl: '', agentModel: 'x', displayName: 'Old model', status: 'complete', createdAt: new Date('2026-11-20T10:30:00Z') });
  const withLegacy = JSON.parse(await hostedState(ctx));
  assert.equal(withLegacy.run, null);
  assert.deepEqual(withLegacy.earlier.map((entry) => entry.id), [again, b]);

  // At most five, however many models there are.
  for (const digit of [6, 7, 8, 9]) await start(digit, 'complete', `1${digit}`);
  rows.ReviewRun.find((row) => row.id === 'legacy').status = 'error';
  assert.equal((await earlier()).length, 5);
});

test('a database that cannot tell about the earlier reviews does not stop the app from opening, and offers none', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { ctx, rows } = testStore();
  const urlOf = (digit) => `https://app.powerbi.com/groups/00000000-0000-0000-0000-000000000001/modeling/00000000-0000-0000-0000-00000000000${digit}`;
  const ids = [];
  for (const [digit, minute] of [[2, '00'], [3, '01']]) {
    const { run } = JSON.parse(await prepareReview(ctx, urlOf(digit), '', token));
    Object.assign(rows.ReviewRun.find((row) => row.id === run.id), { status: 'complete', createdAt: new Date(`2026-11-20T10:${minute}:00Z`) });
    ids.push(run.id);
  }
  const data = ctx.getDataClient();
  const real = data.AgentArtifact;
  // The last review's account can be read; the one of the other model cannot.
  const flaky = {
    ...ctx,
    getDataClient: () => ({
      ...data,
      AgentArtifact: {
        ...real,
        select: (fields) => {
          const query = real.select(fields);
          const where = query.where.bind(query);
          query.where = (filter) => {
            if (filter?.referenceId?.eq === ids[0]) throw new Error('HTTP Error 503');
            return where(filter);
          };
          return query;
        },
      },
    }),
  };
  const state = JSON.parse(await hostedState(flaky));
  assert.equal(state.run.id, ids[1], 'the last review is still offered');
  assert.deepEqual(state.earlier, [], 'and the others are left out instead of failing the page');
});

test('model preparation validates and normalizes inputs and the user token before reading or storing anything', async () => {
  const { ctx, rows } = testStore();
  await assert.rejects(prepareReview(ctx, null, '', token), /Select a semantic model/);
  await assert.rejects(prepareReview(ctx, url, null, token), /Select a semantic model/);
  await assert.rejects(prepareReview(ctx, url, '', 'not-a-token'), /Sign in again/);
  await assert.rejects(prepareReview(ctx, url, '', userToken({ appid: '99999999-9999-4999-8999-999999999999' })), /not issued to this app/);
  await assert.rejects(prepareReview(ctx, url, '', userToken({ exp: Math.floor(Date.now() / 1000) - 10 })), /Sign in again/);
  assert.equal(requests.length, 0);
  assert.equal(rows.ReviewRun.length, 0);
  const state = JSON.parse(await prepareReview(ctx, `  ${url}  `, ' ', token));
  assert.equal(state.run.modelUrl, url);
  assert.equal(state.run.dataAgentUrl, '');
  const fabric = requests.filter(({ target }) => target.includes('api.fabric.microsoft.com'));
  assert.ok(fabric.length >= 2);
  for (const { init } of fabric) assert.equal(new Headers(init.headers).get('Authorization'), `Bearer ${token}`);
  assert.ok(rows.AgentArtifact.some((row) => row.name === 'run-identity'));
});

test('a review can only continue under the Microsoft identity that loaded the model', async () => {
  const { ctx } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  const other = userToken({ oid: '44444444-4444-4444-8444-444444444444' });
  await assert.rejects(runReviewItems(ctx, run.id, ['i01'], other), /different Microsoft account/);
  await assert.rejects(runReviewItems(ctx, run.id, ['i01'], ''), /Sign in again/);
  const before = requests.length;
  await assert.rejects(runReviewItems(ctx, run.id, ['i01'], userToken({ tid: '55555555-5555-4555-8555-555555555555' })), /different tenant/);
  assert.equal(requests.length, before);
});

test('a review run first proves the token is genuine and the user can still read the model, before any agent work starts', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  const before = requests.length;
  modelAccess = 401;
  await assert.rejects(runReviewItems(ctx, run.id, ['i01'], token), /Sign in again/);
  modelAccess = 403;
  await assert.rejects(runReviewItems(ctx, run.id, ['i01'], token), /does not have access to this semantic model/);
  const attempted = requests.slice(before);
  assert.ok(attempted.length >= 2 && attempted.every(({ target }) => target.includes('api.powerbi.com')), 'only the access probe ran');
  assert.equal(rows.ReviewRun[0].status, 'ready');
  assert.equal(rows.ReviewFinding.length, 0);
});

test('a step leaves a trace of where it was; a caller that does not own the run leaves none', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  const traceRows = () => rows.AgentArtifact.filter((row) => row.name === 'step-trace');
  const other = userToken({ oid: '44444444-4444-4444-8444-444444444444' });
  await assert.rejects(runReviewItems(ctx, run.id, ['i01'], other), /different Microsoft account/);
  assert.equal(traceRows().length, 0, 'a caller that is refused before the run is theirs writes nothing');

  output = [verdict('i01', 'warn')];
  await runReviewItems(ctx, run.id, ['i01'], token);
  const trace = JSON.parse(await readArtifact(ctx, run.id, 'step-trace'));
  assert.deepEqual(trace.items, ['i01']);
  assert.equal(trace.state, 'finished');
  const events = trace.events.join('\n');
  for (const expected of [/started/, /access confirmed/, /model loaded/, /agent starts with 1[89]\ds/, /conversation started/, /round 1: asking the agent/, /agent finished: 1 of 1 verdicts/, /verdicts saved/]) {
    assert.match(events, expected);
  }
  assert.match(trace.events.at(-1), /answered$/);

  modelAccess = 403;
  await assert.rejects(runReviewItems(ctx, run.id, ['i02'], token), /does not have access to this semantic model/);
  const failed = JSON.parse(await readArtifact(ctx, run.id, 'step-trace'));
  assert.deepEqual(failed.items, ['i02'], 'the newest step replaces the previous trace');
  assert.equal(failed.state, 'finished');
  assert.match(failed.events.at(-1), /failed: Your Microsoft account does not have access/);
  assert.ok(traceRows().length <= 2, 'one small record per run, not one per step');
});

test('a step that begins while another step of the same review runs keeps its trace under its own name, so that two steps never rewrite one record', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  const inner = globalThis.fetch;
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  globalThis.fetch = async (target, init) => {
    if (String(target).includes('/responses?')) await held;
    return inner(target, init);
  };
  const names = () => new Set(rows.AgentArtifact.filter((row) => /^step-trace/.test(row.name)).map((row) => row.name));
  const until = async (done) => { for (let tries = 0; tries < 400 && !done(); tries++) await new Promise((resolve) => setTimeout(resolve, 5)); assert.ok(done(), 'the step started'); };
  output = [verdict('i01', 'warn')];
  const first = runReviewItems(ctx, run.id, ['i01'], token);
  await until(() => names().has('step-trace'));
  output = [verdict('i01', 'warn'), verdict('i02', 'warn')];
  const second = runReviewItems(ctx, run.id, ['i02'], token);
  await until(() => names().has('step-trace-i02'));
  assert.deepEqual([...names()].sort(), ['step-trace', 'step-trace-i02']);
  assert.deepEqual(JSON.parse(await readArtifact(ctx, run.id, 'step-trace')).items, ['i01'], 'the first step keeps the shared record');
  assert.deepEqual(JSON.parse(await readArtifact(ctx, run.id, 'step-trace-i02')).items, ['i02'], 'the step that began next to it writes its own');
  release();
  await Promise.all([first, second]);
  assert.equal(JSON.parse(await readArtifact(ctx, run.id, 'step-trace')).state, 'finished');
  assert.equal(JSON.parse(await readArtifact(ctx, run.id, 'step-trace-i02')).state, 'finished');

  // Once nothing else runs, a step is alone again and goes back to the shared record.
  globalThis.fetch = inner;
  output = [verdict('i03', 'warn')];
  await runReviewItems(ctx, run.id, ['i03'], token);
  assert.deepEqual(JSON.parse(await readArtifact(ctx, run.id, 'step-trace')).items, ['i03']);
});

test('a step says that the model deployment turned a run away for lack of tokens, so that the page runs fewer steps at once', async () => {
  const { ctx } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  output = [verdict('i01', 'warn')];
  const calm = JSON.parse(await runReviewItems(ctx, run.id, ['i01'], token));
  assert.equal('throttled' in calm, false, 'a step that was served says nothing about it');

  const inner = globalThis.fetch;
  let turnedAway = false;
  globalThis.fetch = async (target, init) => {
    if (String(target).includes('/responses?') && !turnedAway) {
      turnedAway = true;
      return new Response(JSON.stringify({ id: 'response', status: 'failed', error: { code: 'rate_limit_exceeded', message: 'Rate limit exceeded' }, output: [] }));
    }
    return inner(target, init);
  };
  output = [verdict('i04', 'warn')];
  const answer = JSON.parse(await runReviewItems(ctx, run.id, ['i04'], token));
  assert.equal(answer.throttled, 1);
  assert.equal(answer.results.find((result) => result.itemId === 'i04').status, 'warn', 'the run was repeated, and the check has its verdict');
});

test('a step that Foundry answered with HTTP 429 before it served it says so too, so that the page runs fewer steps at once', async () => {
  const { ctx } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  const inner = globalThis.fetch;
  let refused = false;
  globalThis.fetch = async (target, init) => {
    if (String(target).includes('/responses?') && !refused) {
      refused = true;
      return new Response(JSON.stringify({ error: { code: 'TooManyRequests', message: 'Too many requests' } }), { status: 429, headers: { 'retry-after': '0' } });
    }
    return inner(target, init);
  };
  output = [verdict('i04', 'warn')];
  const answer = JSON.parse(await runReviewItems(ctx, run.id, ['i04'], token));
  assert.equal(answer.throttled, 1);
  assert.equal(answer.results.find((result) => result.itemId === 'i04').status, 'warn', 'the request was repeated, and the check has its verdict');
});

const sessionOf = (rows, agent = 'model', lane = 1) => {
  const text = rows.AgentArtifact.filter((row) => row.name === `session-${agent}-${lane}`).sort((a, b) => a.part - b.part).map((row) => row.content).join('');
  return text ? JSON.parse(text) : undefined;
};
const conversationsStarted = () => requests.filter(({ target }) => target.includes('/conversations?')).length;
const firstInputs = () => requests.filter(({ target, init }) => target.includes('/responses?') && typeof JSON.parse(init.body).input === 'string').map(({ init }) => JSON.parse(init.body));

test('quick steps that ask for it go on in one conversation, one after the other, and say so in their trace', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  output = [verdict('i08', 'warn')];
  await runReviewItems(ctx, run.id, ['i08'], token, { session: true });
  const first = sessionOf(rows);
  assert.deepEqual([first.steps, first.busy, first.tokens >= 0], [1, false, true]);
  assert.match(first.conversationId, /^conversation-\d+$/);
  assert.equal(conversationsStarted(), 1);
  assert.match(firstInputs()[0].input, /^Use the harness skill tool to load/, 'the first step is told everything');

  requests.length = 0;
  output = [verdict('i04', 'warn')];
  await runReviewItems(ctx, run.id, ['i04'], token, { session: true });
  assert.equal(conversationsStarted(), 0, 'the second step starts no conversation');
  const [second] = firstInputs();
  assert.equal(second.conversation, first.conversationId);
  assert.match(second.input, /^Next step of this review, in the same conversation/);
  assert.doesNotMatch(second.input, /How to decide the status of each item/);
  assert.deepEqual([sessionOf(rows).steps, sessionOf(rows).conversationId, sessionOf(rows).busy], [2, first.conversationId, false]);
  const events = JSON.parse(await readArtifact(ctx, run.id, 'step-trace')).events.join('\n');
  assert.match(events, /conversation: going on in the one of the earlier steps \(step 2, about \d+K tokens in it\)/);
  assert.match(events, /conversation continued/);
});

test('a step that does not ask for it, and the checks that run live queries, keep a conversation of their own and leave the session as it was', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  output = [verdict('i08', 'warn')];
  await runReviewItems(ctx, run.id, ['i08'], token);
  assert.equal(sessionOf(rows), undefined, 'a step that does not ask for it writes and reads no session');
  await runReviewItems(ctx, run.id, ['i08'], token, { session: true });
  const kept = sessionOf(rows);
  for (const [ids, why] of [[['i02'], 'i02 runs live queries'], [['i70'], 'i70 prepares the questions']]) {
    requests.length = 0;
    output = ids.map((id) => verdict(id, 'warn'));
    if (ids[0] === 'i70') output = [tool('record_validation_questions', { cases }), verdict('i70', 'pass')];
    await runReviewItems(ctx, run.id, ids, token, { session: true });
    assert.equal(conversationsStarted(), 1, `${why}: its own conversation`);
    assert.doesNotMatch(firstInputs()[0].input, /^Next step of this review/);
    assert.deepEqual(sessionOf(rows), kept, `${why}: the session is as it was`);
  }
});

test('a session that is busy, old, full or of another agent is not gone on in, and the step says why', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  output = [verdict('i08', 'warn')];
  await runReviewItems(ctx, run.id, ['i08'], token, { session: true });
  const saved = () => rows.AgentArtifact.filter((row) => row.name === 'session-model-1');
  const stored = sessionOf(rows);
  const reasons = [
    [{ busy: true }, /in use, or a step was cut off/],
    [{ at: Date.now() - 6 * 60_000 }, /idle 6 min, cache expired/],
    [{ tokens: 60_000 }, /already 60K tokens/],
    [{ steps: 6 }, /already 6 steps/],
    [{ conversationId: '' }, /none yet/],
  ];
  for (const [change, why] of reasons) {
    saved().forEach((row) => { row.content = JSON.stringify({ ...stored, ...change }); });
    requests.length = 0;
    output = [verdict('i04', 'warn')];
    await runReviewItems(ctx, run.id, ['i04'], token, { session: true });
    assert.equal(conversationsStarted(), 1, JSON.stringify(change));
    assert.doesNotMatch(firstInputs()[0].input, /^Next step of this review/);
    assert.match(JSON.parse(await readArtifact(ctx, run.id, 'step-trace')).events.join('\n'), new RegExp(`conversation: a new one, kept for the next step \\(the earlier one was not used: ${why.source}`));
    assert.deepEqual([sessionOf(rows).steps, sessionOf(rows).busy], [1, false], 'the new conversation is the session from now on');
  }
  // The agent of the Prep for AI configuration has a session of its own.
  requests.length = 0;
  output = [verdict('i23', 'warn')];
  await runReviewItems(ctx, run.id, ['i23'], token, { session: true });
  assert.equal(conversationsStarted(), 1);
  assert.ok(sessionOf(rows, 'prepai'), 'it keeps its own');
  assert.equal(sessionOf(rows).conversationId === sessionOf(rows, 'prepai').conversationId, false);
});

test('a step that did not finish all its checks, or failed, does not leave a conversation to go on in', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  output = [verdict('i08', 'warn')];
  await runReviewItems(ctx, run.id, ['i08'], token, { session: true });
  assert.ok(sessionOf(rows).conversationId);
  output = [];
  await runReviewItems(ctx, run.id, ['i04'], token, { session: true });
  assert.equal(sessionOf(rows).conversationId, '', 'nothing was recorded: the conversation is not kept');
  assert.equal(sessionOf(rows).busy, false);

  // A step whose requests fail ends in execution errors, and the conversation that may be half way through a response is not kept either.
  output = [verdict('i04', 'warn')];
  await runReviewItems(ctx, run.id, ['i04'], token, { session: true });
  assert.ok(sessionOf(rows).conversationId);
  const inner = globalThis.fetch;
  globalThis.fetch = async (target, init) => {
    if (String(target).includes('/responses?')) throw new Error('The connection was reset.');
    return inner(target, init);
  };
  const answer = JSON.parse(await runReviewItems(ctx, run.id, ['i05'], token, { session: true }));
  assert.equal(answer.results.find((result) => result.itemId === 'i05').status, 'error');
  assert.equal(sessionOf(rows).conversationId, '');
  assert.equal(sessionOf(rows).busy, false);
});

test('steps that run at the same time go on in conversations of their own lane, and two steps of one lane never share one', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  const inner = globalThis.fetch;
  let release;
  let held = new Promise((resolve) => { release = resolve; });
  globalThis.fetch = async (target, init) => {
    if (String(target).includes('/responses?')) await held;
    return inner(target, init);
  };
  const until = async (done) => { for (let tries = 0; tries < 400 && !done(); tries++) await new Promise((resolve) => setTimeout(resolve, 5)); assert.ok(done(), 'the step started'); };
  // Two steps at the same time, each in a lane of its own: neither sees the other's conversation, and both keep theirs.
  output = [verdict('i08', 'warn'), verdict('i04', 'warn')];
  const first = runReviewItems(ctx, run.id, ['i08'], token, { session: 1 });
  await until(() => sessionOf(rows, 'model', 1)?.busy === true);
  const second = runReviewItems(ctx, run.id, ['i04'], token, { session: 2 });
  await until(() => sessionOf(rows, 'model', 2)?.busy === true);
  release();
  await Promise.all([first, second]);
  const [one, two] = [sessionOf(rows, 'model', 1), sessionOf(rows, 'model', 2)];
  assert.deepEqual([one.busy, two.busy, one.steps, two.steps], [false, false, 1, 1]);
  assert.notEqual(one.conversationId, two.conversationId, 'a conversation of each lane');
  assert.equal(conversationsStarted(), 2);
  assert.match(JSON.parse(await readArtifact(ctx, run.id, 'step-trace')).events.concat(JSON.parse(await readArtifact(ctx, run.id, 'step-trace-i04')).events).join('\n'), /conversation \(lane 2\): a new one, kept for the next step/);

  // The next step of each lane goes on in the conversation of that lane.
  held = Promise.resolve();
  requests.length = 0;
  output = [verdict('i05', 'warn'), verdict('i06', 'warn')];
  await Promise.all([runReviewItems(ctx, run.id, ['i05'], token, { session: 2 }), runReviewItems(ctx, run.id, ['i06'], token, { session: 1 })]);
  assert.equal(conversationsStarted(), 0, 'both go on');
  assert.deepEqual(firstInputs().map((body) => body.conversation).sort(), [one.conversationId, two.conversationId].sort());
  assert.deepEqual([sessionOf(rows, 'model', 1).steps, sessionOf(rows, 'model', 2).steps], [2, 2]);
  assert.equal(sessionOf(rows, 'model', 1).conversationId, one.conversationId);
  assert.equal(sessionOf(rows, 'model', 2).conversationId, two.conversationId);

  // Two steps that are given the same lane at the same time (a page that went wrong): the one that comes second finds the conversation in use, and has one of its own.
  held = new Promise((resolve) => { release = resolve; });
  requests.length = 0;
  output = [verdict('i05', 'warn'), verdict('i06', 'warn')];
  const third = runReviewItems(ctx, run.id, ['i05'], token, { session: 1 });
  await until(() => sessionOf(rows, 'model', 1)?.busy === true);
  const fourth = runReviewItems(ctx, run.id, ['i06'], token, { session: 1 });
  await until(() => rows.AgentArtifact.some((row) => row.name === 'step-trace-i06'));
  release();
  await Promise.all([third, fourth]);
  const events = JSON.parse(await readArtifact(ctx, run.id, 'step-trace-i06')).events.join('\n');
  assert.match(events, /the earlier one was not used: in use, or a step was cut off/, 'the step that began second has a conversation of its own');
});

test('only a whole lane number from 1 to 8 asks for a conversation to go on in, and an older page that sends a flag is lane 1', async () => {
  assert.deepEqual([1, 2, 8, true].map(laneOf), [1, 2, 8, 1]);
  assert.deepEqual([0, 9, -1, 1.5, '1', '2', null, undefined, false, {}, NaN].map(laneOf), [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  output = [verdict('i08', 'warn')];
  for (const unusable of [0, 9, 1.5, '1', false]) await runReviewItems(ctx, run.id, ['i08'], token, { session: unusable });
  assert.equal(rows.AgentArtifact.some((row) => /^session-/.test(row.name)), false, 'nothing is read or written for a request that names no lane');
  await runReviewItems(ctx, run.id, ['i08'], token, { session: true });
  assert.ok(sessionOf(rows, 'model', 1), 'the flag of the earlier page is lane 1');
  assert.equal(sessionOf(rows, 'model', 2), undefined);
});

test('a step that Foundry cannot go on in the earlier conversation for starts a new one from the whole task, and keeps that', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  output = [verdict('i08', 'warn')];
  await runReviewItems(ctx, run.id, ['i08'], token, { session: true });
  const earlier = sessionOf(rows).conversationId;
  const inner = globalThis.fetch;
  globalThis.fetch = async (target, init) => {
    if (String(target).includes('/responses?') && JSON.parse(init.body).conversation === earlier) {
      return new Response(JSON.stringify({ error: { code: 'not_found', message: `Conversation '${earlier}' not found.` } }), { status: 404 });
    }
    return inner(target, init);
  };
  output = [verdict('i04', 'warn')];
  const answer = JSON.parse(await runReviewItems(ctx, run.id, ['i04'], token, { session: true }));
  assert.equal(answer.results.find((result) => result.itemId === 'i04').status, 'warn');
  const now = sessionOf(rows);
  assert.notEqual(now.conversationId, earlier);
  assert.equal(now.steps, 1, 'it counts from its own start');
  assert.match(JSON.parse(await readArtifact(ctx, run.id, 'step-trace')).events.join('\n'), /the conversation of the earlier step could not be gone on in/);
});

test('a step does not go on in a conversation that read a copy of the model that the review has since replaced', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  output = [verdict('i08', 'warn')];
  await runReviewItems(ctx, run.id, ['i08'], token, { session: true });
  const first = sessionOf(rows);
  assert.equal(first.stamp, (await loadSnapshot(ctx, run.id)).stamp, 'the session says which copy of the model its conversation read');
  // An applied change or a reload stores a new copy of the model.
  await writeArtifact(ctx, run.id, 'model-definition', await readArtifact(ctx, run.id, 'model-definition'));
  assert.notEqual((await loadSnapshot(ctx, run.id)).stamp, first.stamp);
  requests.length = 0;
  output = [verdict('i04', 'warn')];
  await runReviewItems(ctx, run.id, ['i04'], token, { session: true });
  assert.equal(conversationsStarted(), 1, 'the conversation holds files that were replaced, so a new one is started');
  assert.doesNotMatch(firstInputs()[0].input, /^Next step of this review/);
  assert.match(JSON.parse(await readArtifact(ctx, run.id, 'step-trace')).events.join('\n'), /the earlier one was not used: the model changed since/);
  const now = sessionOf(rows);
  assert.notEqual(now.conversationId, first.conversationId);
  assert.equal(now.stamp, (await loadSnapshot(ctx, run.id)).stamp, 'the new conversation read the new copy');
  // The step after that goes on in it.
  requests.length = 0;
  output = [verdict('i05', 'warn')];
  await runReviewItems(ctx, run.id, ['i05'], token, { session: true });
  assert.equal(conversationsStarted(), 0);
  assert.equal(sessionOf(rows).conversationId, now.conversationId);
});

test('a step whose closing round fails keeps its verdicts, starts no conversation for them and leaves no conversation to go on in', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  output = [verdict('i08', 'warn')];
  const inner = globalThis.fetch;
  globalThis.fetch = async (target, init) => {
    if (String(target).includes('/responses?') && typeof JSON.parse(init.body).input !== 'string') {
      return new Response(JSON.stringify({ error: { code: 'bad_request', message: 'Unknown call ids: record_item_result' } }), { status: 400 });
    }
    return inner(target, init);
  };
  const answer = JSON.parse(await runReviewItems(ctx, run.id, ['i08'], token, { session: true }));
  assert.equal(answer.results.find((result) => result.itemId === 'i08').status, 'warn', 'the verdict was recorded before the closing round');
  assert.equal(conversationsStarted(), 1, 'no conversation is started for a task that has nothing left in it');
  assert.equal(sessionOf(rows).conversationId, '', 'a conversation whose results were not handed back is not kept');
  assert.equal(sessionOf(rows).busy, false);
  assert.match(JSON.parse(await readArtifact(ctx, run.id, 'step-trace')).events.join('\n'), /the closing round failed/);
});

test('a step whose verdicts the database refused still gives its conversation back for the next step', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  failing(ctx, { onFindingSelect: () => refuses('HTTP Error 401')() });
  output = [verdict('i08', 'warn')];
  const answer = JSON.parse(await runReviewItems(ctx, run.id, ['i08'], token, { session: true }));
  assert.match(answer.saveError, /HTTP Error 401/);
  const kept = sessionOf(rows);
  assert.match(kept.conversationId, /^conversation-\d+$/, 'the agent finished its work: it is the database that refused');
  assert.deepEqual([kept.busy, kept.steps], [false, 1]);
});

test('a failed agent becomes an execution error that survives reload and cannot produce a complete summary', async () => {
  const { ctx, rows } = testStore();
  const prepared = JSON.parse(await prepareReview(ctx, url, '', token));
  const id = prepared.run.id;
  const result = JSON.parse(await runReviewItems(ctx, id, ['i01'], token));
  assert.equal(result.results[0].status, 'error');
  assert.equal(result.results[0].itemId, 'i01');
  assert.match(result.errors.i01, /without recording/);
  const restored = JSON.parse(await reviewState(ctx, id));
  assert.deepEqual(restored.results, result.results);
  const report = JSON.parse(await reviewReport(ctx, id));
  assert.match(report.html, /Execution error/);
  assert.match(report.markdown, /Execution errors: 1/);
  assert.match(report.markdown, /Technical evidence/);
  assert.match(report.markdown, /Pass 0 · Warn 0 · Fail 0 · N\/A 0/, 'the counter of manual verdicts, which no check gives any more, is left out when there is none');
  await assert.rejects(summarizeReview(ctx, id), /Run all checklist items/);
  assert.equal(rows.ReviewRun[0].status, 'partial');
});

test('a re-run that does not finish keeps the verdict of the earlier run, says so, and keeps its tick', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  output = [verdict('i01', 'warn')];
  await runReviewItems(ctx, run.id, ['i01'], token);
  await setItemSignoff(ctx, run.id, 'i01', true);
  const stamp = rows.ReviewFinding[0].updatedAt;
  await new Promise((resolve) => setTimeout(resolve, 5));

  output = [];
  const answer = JSON.parse(await runReviewItems(ctx, run.id, ['i01'], token));
  const [kept] = answer.results;
  assert.equal(kept.status, 'warn', 'an execution error is not an assessment, so it never replaces one');
  assert.equal(kept.headline, 'Finding i01');
  assert.equal(kept.recommendation, '- Use none for ID summarization.');
  assert.match(kept.evidence, /^- \*\*Re-run did not finish \(\d{4}-\d\d-\d\d \d\d:\d\d UTC\):\*\* .*without recording.* The result below is from an earlier run on this model\.\n- \*\*Column:\*\* A\[ID\]$/);
  assert.deepEqual(answer.kept, ['i01']);
  assert.match(answer.errors.i01, /without recording/, 'the page still learns why the run did not finish');
  assert.ok(rows.ReviewFinding[0].updatedAt > stamp, 'the stamp moves, which is how a page that lost the answer tells that the step saved it');
  assert.equal(rows.ReviewSignoff[0].done, true, 'the tick stays: the verdict it was made against did not change');
  assert.deepEqual(JSON.parse(await reviewState(ctx, run.id)).results, answer.results);
  assert.match(JSON.parse(await readArtifact(ctx, run.id, 'step-trace-i01')).events.join('\n'), /the earlier verdict of i01 was kept because this run did not finish/);
  assert.match(JSON.parse(await reviewReport(ctx, run.id)).markdown, /Re-run did not finish/, 'the report says which results are from an earlier run');
});

test('the note about a re-run that did not finish is never stacked, and a run that finishes replaces both the result and the note', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  output = [verdict('i01', 'fail')];
  await runReviewItems(ctx, run.id, ['i01'], token);
  const original = rows.ReviewFinding[0].evidence;
  output = [];
  for (let attempt = 0; attempt < 3; attempt++) await runReviewItems(ctx, run.id, ['i01'], token);
  assert.equal(rows.ReviewFinding[0].status, 'fail');
  assert.equal(rows.ReviewFinding[0].evidence.split('Re-run did not finish').length, 2, 'one note however often it happens');
  assert.ok(rows.ReviewFinding[0].evidence.endsWith(`\n${original}`), 'the earlier evidence is untouched below it');

  output = [verdict('i01', 'pass')];
  const answer = JSON.parse(await runReviewItems(ctx, run.id, ['i01'], token));
  assert.equal(answer.results[0].status, 'pass');
  assert.equal(answer.results[0].evidence, '- **Column:** A[ID]');
  assert.deepEqual(answer.kept, []);
});

test('a check that never had a verdict is still an execution error, and a later failure only replaces its reason', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  output = [];
  const first = JSON.parse(await runReviewItems(ctx, run.id, ['i01'], token));
  assert.equal(first.results[0].status, 'error');
  assert.deepEqual(first.kept, []);
  rows.ReviewFinding[0].evidence = '- **Reason:** an older reason';
  const second = JSON.parse(await runReviewItems(ctx, run.id, ['i01'], token));
  assert.equal(second.results[0].status, 'error');
  assert.match(second.results[0].evidence, /without recording/);
  assert.deepEqual(second.kept, []);
  assert.equal(rows.ReviewFinding.length, 1);
});

test('a question set that could not be prepared again leaves the earlier one, the verdict of i70 and the checks that use it as they were', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  output = [tool('record_validation_questions', { cases }), verdict('i70', 'pass')];
  await runReviewItems(ctx, run.id, ['i70'], token);
  output = [verdict('i71', 'warn')];
  await runReviewItems(ctx, run.id, ['i71'], token);
  const questions = await readArtifact(ctx, run.id, 'validation-questions');

  output = [];
  const answer = JSON.parse(await runReviewItems(ctx, run.id, ['i70'], token));
  assert.deepEqual(answer.kept, ['i70']);
  assert.deepEqual(answer.results.map((entry) => `${entry.itemId}:${entry.status}`).sort(), ['i70:pass', 'i71:warn']);
  assert.equal(answer.questionsReady, true);
  assert.equal(await readArtifact(ctx, run.id, 'validation-questions'), questions);
  assert.ok(!rows.ReviewFinding.find((finding) => finding.itemId === 'i71').evidence.includes('Re-run did not finish'), 'the dependent check was not touched');
});

test('verdicts that a step hands back are kept in front of an execution error the same way', async () => {
  const { ctx } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  output = [verdict('i01', 'warn')];
  await runReviewItems(ctx, run.id, ['i01'], token);
  const sealed = sealVerdicts(ctx, run.id, [
    { itemId: 'i01', status: 'error', headline: 'The agent could not complete this check.', evidence: '- **Reason:** the step ran out of time', recommendation: '- Run it again.', fixable: false },
    { itemId: 'i02', status: 'error', headline: 'The agent could not complete this check.', evidence: '- **Reason:** the step ran out of time', recommendation: '- Run it again.', fixable: false },
  ]);
  const state = JSON.parse(await saveReviewFindings(ctx, run.id, sealed.payload, sealed.seal));
  const byItem = Object.fromEntries(state.results.map((entry) => [entry.itemId, entry]));
  assert.equal(byItem.i01.status, 'warn');
  assert.match(byItem.i01.evidence, /^- \*\*Re-run did not finish \(.*\):\*\* the step ran out of time\. The result below is from an earlier run/);
  assert.equal(byItem.i02.status, 'error', 'a check that never had a verdict stays an execution error');
});

test('re-running a check updates the same record and does not inflate counters or mutate source files', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  output = [verdict('i01', 'warn')];
  await runReviewItems(ctx, run.id, ['i01'], token);
  const firstId = rows.ReviewFinding[0].id;
  output = [verdict('i01', 'pass')];
  const result = JSON.parse(await runReviewItems(ctx, run.id, ['i01'], token));
  assert.equal(result.results.length, 1);
  assert.equal(result.results[0].status, 'pass');
  assert.equal(rows.ReviewFinding[0].id, firstId);
  assert.equal(rows.ReviewFinding[0].owner_id, 'test-owner');
  assert.ok(requests.every(({ target }) => !/updateDefinition|refresh|refreshes/.test(target)));
  assert.equal(requests.filter(({ target }) => target.includes('getDefinition')).length, 1);
});

test('the details of a finding show the DAX of a code block as it is, and its raw HTML as text', async () => {
  const { ctx } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  output = [tool('record_item_result', {
    item_id: 'i01', status: 'warn', headline: 'Finding i01', fixable: false,
    evidence: '- **Seen:** <img src=x onerror=alert(1)> and <b>bold</b>, with a < b in prose',
    recommendation: "- Use this measure:\n\n```dax\nFILTER ( VALUES ( 'Date'[Date] ), DAY ( 'Date'[Date] ) <= 28 )\n```\n\nand `a <= b` inline.",
  })];
  await runReviewItems(ctx, run.id, ['i01'], token);
  const html = await itemDetails(ctx, run.id, 'i01');
  assert.match(html, /DAY \( &#39;Date&#39;\[Date\] \) &lt;= 28 \)/, 'a comparison in a code block is escaped once, so it reads <=');
  assert.match(html, /<code>a &lt;= b<\/code>/);
  assert.doesNotMatch(html, /&amp;lt;/, 'nothing is escaped twice');
  assert.doesNotMatch(html, /<img|<b>bold/, 'raw HTML is never rendered');
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /a &lt; b in prose/);
});

test('a finding is saved without the source markers of the agent, and one saved with them is shown and exported without them', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  const link = '[DIVIDE function vs. divide operator](https://learn.microsoft.com/dax/best-practices/dax-divide-function-operator)';
  output = [tool('record_item_result', {
    item_id: 'i01', status: 'warn', headline: 'Finding i01', fixable: false,
    evidence: `- **Guidance:** Microsoft recommends DIVIDE (${link}). 【source:hsrc_23260fc5de477cca】`,
    recommendation: '- Use DIVIDE. 【4:0†source】',
  })];
  await runReviewItems(ctx, run.id, ['i01'], token);
  const saved = rows.ReviewFinding.find((row) => row.itemId === 'i01');
  assert.equal(saved.evidence, `- **Guidance:** Microsoft recommends DIVIDE (${link}).`);
  assert.equal(saved.recommendation, '- Use DIVIDE.');

  // A finding saved before the markers were removed at the source.
  saved.evidence += '\n- **Also:** see 【source:hsrc_8fcdc2c22f3cc44b】 the variables guidance.';
  const html = await itemDetails(ctx, run.id, 'i01');
  assert.doesNotMatch(html, /【|hsrc_/);
  assert.match(html, /see the variables guidance\./);
  assert.match(html, /href="https:\/\/learn\.microsoft\.com\/dax\/best-practices\/dax-divide-function-operator"/, 'the link to the source stays');
  const report = JSON.parse(await reviewReport(ctx, run.id));
  assert.doesNotMatch(report.html, /【|hsrc_/);
  assert.doesNotMatch(report.markdown, /【|hsrc_/);
  assert.match(report.markdown, /see the variables guidance\./);
});

test('a verdict that counted what is in place is saved with it, reaches the page as parts with what they earn, is sealed with the rest, and is replaced when the check runs again', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  const progress = [{ what: 'columns', done: 8, of: 10 }];
  const counted = (status, extra) => tool('record_item_result', {
    item_id: 'i01', status, headline: 'Finding i01', evidence: '- **Column:** A[ID]', recommendation: status === 'pass' ? '' : '- Use none for ID summarization.', fixable: false, ...extra,
  });
  output = [counted('warn', { progress })];
  const state = JSON.parse(await runReviewItems(ctx, run.id, ['i01'], token));
  assert.equal(rows.ReviewFinding[0].progress, '[{"what":"columns","done":8,"of":10}]', 'the database holds the parts as JSON text');
  assert.deepEqual(state.results[0].progress, { parts: progress, percent: 80, earns: 80 }, 'the page is given the parts, how far along they are and what that earns, not the text');
  assert.deepEqual([state.approval.readiness.tiers.important.counted, state.approval.readiness.tiers.important.inPlace], [1, 80]);
  assert.equal(state.approval.readiness.tiers.showstopper.counted, undefined);

  const { itemDetails } = await import('../dist/review.js');
  assert.match(await itemDetails(ctx, run.id, 'i01'), /<p class="progress">In place: columns 8 of 10 \(80 %\)\. This check earns 80 % of its points\.<\/p>/);
  const report = JSON.parse(await reviewReport(ctx, run.id));
  assert.match(report.markdown, /_In place: columns 8 of 10 \(80 %\)\. This check earns 80 % of its points\._/);
  assert.match(report.html, /In place: columns 8 of 10 \(80 %\)\. This check earns 80 % of its points\./);

  // What a step could not save travels sealed back to the page: the parts are part of what the seal covers.
  const sealed = sealVerdicts(ctx, run.id, [{ itemId: 'i02', status: 'fail', headline: 'Finding i02', evidence: '- x', recommendation: '- y', fixable: false, progress: [{ what: 'tables', done: 1, of: 4 }] }]);
  const saved = JSON.parse(await saveReviewFindings(ctx, run.id, sealed.payload, sealed.seal));
  assert.deepEqual(saved.results.find((entry) => entry.itemId === 'i02').progress, { parts: [{ what: 'tables', done: 1, of: 4 }], percent: 25, earns: 25 });
  await assert.rejects(saveReviewFindings(ctx, run.id, sealed.payload.replace('"done":1', '"done":3'), sealed.seal), /do not come from this review/, 'a count that was changed on the way is refused');

  // A later run that counted nothing, a pass, or an execution error leaves no count behind.
  for (const next of [counted('warn'), counted('pass')]) {
    output = [next];
    const again = JSON.parse(await runReviewItems(ctx, run.id, ['i01'], token));
    assert.equal(rows.ReviewFinding.find((row) => row.itemId === 'i01').progress, '');
    assert.equal('progress' in again.results.find((entry) => entry.itemId === 'i01'), false);
    output = [counted('warn', { progress })];
    await runReviewItems(ctx, run.id, ['i01'], token);
  }
  assert.equal('progress' in JSON.parse(await reviewState(ctx, run.id)).results.find((entry) => entry.itemId === 'i01'), true);

  // A row from before the column existed reads as a check that counted nothing.
  delete rows.ReviewFinding.find((row) => row.itemId === 'i01').progress;
  assert.equal('progress' in JSON.parse(await reviewState(ctx, run.id)).results.find((entry) => entry.itemId === 'i01'), false);
});

test('re-running a check withdraws a tick made against an older verdict, including when the question set changes', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  output = [verdict('i01', 'warn')];
  await runReviewItems(ctx, run.id, ['i01'], token);
  await setItemSignoff(ctx, run.id, 'i01', true);
  assert.equal(rows.ReviewSignoff[0].done, true);
  output = [verdict('i01', 'fail')];
  await runReviewItems(ctx, run.id, ['i01'], token);
  assert.equal(rows.ReviewSignoff[0].done, false, 'a changed verdict withdraws the stored tick');
  output = [verdict('i01', 'warn')];
  await runReviewItems(ctx, run.id, ['i01'], token);
  assert.equal(rows.ReviewSignoff[0].done, false, 'returning to the old verdict does not revive it');
  assert.deepEqual(JSON.parse(await reviewState(ctx, run.id)).approval.pendingItems, ['i01']);

  output = [tool('record_validation_questions', { cases }), verdict('i70', 'pass')];
  await runReviewItems(ctx, run.id, ['i70'], token);
  output = [verdict('i71', 'warn')];
  await runReviewItems(ctx, run.id, ['i71'], token);
  await setItemSignoff(ctx, run.id, 'i71', true);
  output = [tool('record_validation_questions', { cases }), verdict('i70', 'pass')];
  await runReviewItems(ctx, run.id, ['i70'], token);
  const tick = rows.ReviewSignoff.find((row) => row.itemId === 'i71');
  assert.equal(rows.ReviewFinding.find((finding) => finding.itemId === 'i71').status, 'error');
  assert.equal(tick.done, false, 'the changed question set withdraws the tick on the dependent check');
  output = [verdict('i71', 'warn')];
  await runReviewItems(ctx, run.id, ['i71'], token);
  assert.equal(tick.done, false, 'a later result with the old status does not revive it');
  assert.ok(JSON.parse(await reviewState(ctx, run.id)).approval.pendingItems.includes('i71'));
});

test('withdrawing a tick or saving a conversation reference can never cost a recorded verdict', async (t) => {
  t.mock.method(console, 'error', () => {});
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  const data = ctx.getDataClient();
  ctx.getDataClient = () => ({
    ...data,
    ReviewSignoff: { ...data.ReviewSignoff, select: (fields) => {
      if (fields.length === 3 && fields.includes('done')) throw new Error('transient sign-off failure');
      return data.ReviewSignoff.select(fields);
    } },
    AgentArtifact: { ...data.AgentArtifact, create: async (row) => {
      if (String(row.name).startsWith('conversation-')) throw new Error('transient artifact failure');
      return data.AgentArtifact.create(row);
    } },
  });
  output = [verdict('i01', 'warn'), verdict('i02', 'fail'), verdict('i03', 'pass')];
  const result = JSON.parse(await runReviewItems(ctx, run.id, ['i01', 'i02', 'i03'], token));
  assert.deepEqual(result.results.map((entry) => `${entry.itemId}:${entry.status}`).sort(), ['i01:warn', 'i02:fail', 'i03:pass']);
  assert.equal(rows.ReviewFinding.length, 3);
});

/** Makes the database refuse (or never answer) selected calls, the way an ended session or a service that went quiet does. */
function failing(ctx, { onFindingSelect, onRunUpdate, onFullFindingSelect }) {
  const data = ctx.getDataClient();
  ctx.getDataClient = () => ({
    ...data,
    ReviewFinding: { ...data.ReviewFinding, select: (fields) => {
      // The read of one verdict (before it is written) selects a few fields; the read of the whole review selects all of them.
      const refusal = fields.length <= 5 ? onFindingSelect?.() : onFullFindingSelect?.();
      if (refusal) return refusal();
      return data.ReviewFinding.select(fields);
    } },
    ReviewRun: { ...data.ReviewRun, update: (...args) => (onRunUpdate ? onRunUpdate() : data.ReviewRun.update(...args)) },
  });
}
/** A query that can be chained as the data client's can, and ends in whatever `execute` does. */
const chain = (execute) => ({ where() { return this; }, first() { return this; }, orderBy() { return this; }, execute });
const refuses = (message) => () => () => { throw new Error(message); };
const hangs = () => () => chain(() => new Promise(() => undefined));

test('verdicts the database refuses after the agent finished travel back sealed, and one more call saves them without running the check again', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  let refusing = true;
  failing(ctx, { onFindingSelect: () => (refusing ? refuses('HTTP Error 401')() : undefined) });
  output = [verdict('i01', 'warn')];
  const answer = JSON.parse(await runReviewItems(ctx, run.id, ['i01'], token));
  assert.equal(rows.ReviewFinding.length, 0, 'nothing could be written');
  assert.match(answer.saveError, /HTTP Error 401/);
  assert.match(answer.unsaved.seal, /^[0-9a-f]{64}$/);
  assert.deepEqual(JSON.parse(answer.unsaved.payload).verdicts.map((entry) => `${entry.itemId}:${entry.status}`), ['i01:warn']);
  assert.equal(answer.results, undefined, 'there is no state to show while the database refuses');
  assert.ok(Array.isArray(answer.tools));
  const trace = JSON.parse(await readArtifact(ctx, run.id, 'step-trace'));
  assert.match(trace.events.join('\n'), /the verdicts were not saved: HTTP Error 401/);
  assert.match(trace.events.at(-1), /answered$/);

  refusing = false;
  const asked = requests.length;
  // The step could not write its own trace to the database that refused it: it travels with the verdicts and is left by the call that saves them.
  const handed = JSON.parse(answer.unsaved.payload).diagnostics;
  assert.equal(handed.saveError, 'HTTP Error 401');
  assert.match(handed.events.join('\n'), /session token/);
  assert.match(handed.events.join('\n'), /the verdicts were not saved: HTTP Error 401/);
  const saved = JSON.parse(await saveReviewFindings(ctx, run.id, answer.unsaved.payload, answer.unsaved.seal));
  const left = JSON.parse(await readArtifact(ctx, run.id, 'step-trace'));
  assert.equal(left.state, 'saved by the page');
  assert.equal(left.saveError, 'HTTP Error 401');
  assert.deepEqual(left.items, ['i01']);
  assert.deepEqual(saved.results.map((entry) => `${entry.itemId}:${entry.status}`), ['i01:warn']);
  assert.equal(requests.length, asked, 'the check was not run again');
  await saveReviewFindings(ctx, run.id, answer.unsaved.payload, answer.unsaved.seal);
  assert.equal(rows.ReviewFinding.length, 1, 'saving the same verdicts again only replaces them');
});

const FABRIC_REFUSAL = "Unable to complete the action because your organization's Fabric compute capacity has exceeded its limits. Try again later.";

test('a step whose queries Fabric refuses because its capacity is over its limits answers with that, and the checks it could not do are errors to run again', async () => {
  const { ctx } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  queryRefusal = FABRIC_REFUSAL;
  output = [tool('run_dax', { query: 'EVALUATE ROW("a", 1)' })];
  const answer = JSON.parse(await runReviewItems(ctx, run.id, ['i01'], token));
  assert.equal(answer.capacityLimited, true);
  assert.deepEqual(answer.results.map((entry) => [entry.itemId, entry.status]), [['i01', 'error']]);
  assert.equal(answer.errors.i01, CAPACITY_LIMIT_TEXT);
  assert.ok(answer.results[0].evidence.includes(CAPACITY_LIMIT_TEXT), 'the verdict itself says why, so that the page can tell the person when it reads it back');
  const events = JSON.parse(await readArtifact(ctx, run.id, 'step-trace')).events.join('\n');
  assert.match(events, /Fabric refused a query because the capacity is over its limits: the step stops/);
  assert.match(events, /the checks without a verdict are execution errors/);
  assert.equal(requests.filter(({ target }) => target.includes('/responses?')).length, 1, 'the agent was not asked again');
});

test('a query that fails for another reason does not mark the step as refused by the capacity', async () => {
  const { ctx } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  output = [tool('run_dax', { query: 'EVALUATE ROW("a", 1)' }), verdict('i01', 'warn')];
  const answer = JSON.parse(await runReviewItems(ctx, run.id, ['i01'], token));
  assert.equal('capacityLimited' in answer, false);
  assert.deepEqual(answer.results.map((entry) => [entry.itemId, entry.status]), [['i01', 'warn']]);
});

test('verdicts that the database refuses are handed back with the news that the capacity refused the queries, so the page stops the run', async () => {
  const { ctx } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  failing(ctx, { onFindingSelect: () => refuses('HTTP Error 401')() });
  queryRefusal = FABRIC_REFUSAL;
  output = [tool('run_dax', { query: 'EVALUATE ROW("a", 1)' })];
  const answer = JSON.parse(await runReviewItems(ctx, run.id, ['i01'], token));
  assert.equal(answer.capacityLimited, true);
  assert.match(answer.unsaved.seal, /^[0-9a-f]{64}$/);
  assert.equal(answer.errors.i01, CAPACITY_LIMIT_TEXT);
  assert.deepEqual(JSON.parse(answer.unsaved.payload).verdicts.map((entry) => `${entry.itemId}:${entry.status}`), ['i01:error']);
});

test('verdicts that come back are saved only when this server sealed them for this run and this user, and only for checks of the review', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  const mine = [{ itemId: 'i01', status: 'warn', headline: 'Finding', evidence: '- **Column:** A[ID]', recommendation: '- Fix it.', fixable: true }];
  const sealed = sealVerdicts(ctx, run.id, mine);
  const refused = /do not come from this review/;
  await assert.rejects(saveReviewFindings(ctx, run.id, sealed.payload.replace('warn', 'pass'), sealed.seal), refused, 'edited verdicts');
  await assert.rejects(saveReviewFindings(ctx, run.id, sealed.payload, '0'.repeat(64)), refused, 'a seal that was not made by this server');
  await assert.rejects(saveReviewFindings(ctx, run.id, sealed.payload, 'not-a-seal'), refused);
  await assert.rejects(saveReviewFindings(ctx, run.id, 5, sealed.seal), refused);
  await assert.rejects(saveReviewFindings(ctx, '99999999-9999-4999-8999-999999999999', sealed.payload, sealed.seal), refused, 'verdicts of another run');
  const stranger = testStore().ctx;
  stranger.accessToken = `x.${Buffer.from(JSON.stringify({ sub: '/tenants/test/users/someone-else', idtyp: 'fmi' })).toString('base64url')}.x`;
  await assert.rejects(saveReviewFindings(stranger, run.id, sealed.payload, sealed.seal), refused, 'verdicts sealed for another user');
  const tooMany = sealVerdicts(ctx, run.id, ['i01', 'i04', 'i05', 'i06'].map((itemId) => ({ ...mine[0], itemId })));
  await assert.rejects(saveReviewFindings(ctx, run.id, tooMany.payload, tooMany.seal), refused, 'a step never has more than three checks');
  const odd = sealVerdicts(ctx, run.id, [{ ...mine[0], status: 'excellent' }]);
  await assert.rejects(saveReviewFindings(ctx, run.id, odd.payload, odd.seal), refused, 'an unknown status');
  const outside = sealVerdicts(ctx, run.id, [{ ...mine[0], itemId: 'i99' }]);
  await assert.rejects(saveReviewFindings(ctx, run.id, outside.payload, outside.seal), /out-of-scope/);
  const dataAgentCheck = sealVerdicts(ctx, run.id, [{ ...mine[0], itemId: 'i51' }]);
  await assert.rejects(saveReviewFindings(ctx, run.id, dataAgentCheck.payload, dataAgentCheck.seal), /out-of-scope/, 'a Data Agent check of a review without one');
  assert.equal(rows.ReviewFinding.length, 0, 'nothing was saved by any of these');
  const state = JSON.parse(await saveReviewFindings(ctx, run.id, sealed.payload, sealed.seal));
  assert.equal(state.results[0].status, 'warn');
});

test('saving a verdict that the step wrote a moment ago replaces it instead of failing, and a withdrawn tick stays withdrawn', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  output = [verdict('i01', 'warn')];
  await runReviewItems(ctx, run.id, ['i01'], token);
  await setItemSignoff(ctx, run.id, 'i01', true);
  const sealed = sealVerdicts(ctx, run.id, [{ itemId: 'i01', status: 'fail', headline: 'Now failing', evidence: '- **Column:** A[ID]', recommendation: '- Fix it.', fixable: true }]);
  // The read that precedes the write finds nothing although the row exists: the create then collides and must fall back to replacing it.
  let first = true;
  failing(ctx, { onFindingSelect: () => { if (!first) return undefined; first = false; return () => chain(async () => []); } });
  const state = JSON.parse(await saveReviewFindings(ctx, run.id, sealed.payload, sealed.seal));
  assert.equal(rows.ReviewFinding.length, 1);
  assert.equal(state.results[0].status, 'fail');
  assert.equal(rows.ReviewSignoff[0].done, false, 'a tick made against the older verdict is withdrawn here too');
});

test('verdicts that are saved keep the step a success when the review cannot be read back; the page asks for the state itself', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  failing(ctx, { onFullFindingSelect: refuses('HTTP Error 401') });
  output = [verdict('i01', 'warn')];
  const answer = JSON.parse(await runReviewItems(ctx, run.id, ['i01'], token));
  assert.equal(answer.stateUnavailable, true);
  assert.equal(answer.unsaved, undefined);
  assert.equal(rows.ReviewFinding.length, 1);
  assert.match(JSON.parse(await readArtifact(ctx, run.id, 'step-trace')).events.join('\n'), /the review could not be read back: HTTP Error 401/);
});

test('a step that cannot finish answers before the platform gives up: with its verdicts when the agent is done, with the stages it reached when it is not', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  output = [verdict('i01', 'warn')];
  failing(ctx, { onFindingSelect: hangs });
  const kept = JSON.parse(await runReviewItems(ctx, run.id, ['i01'], token, { deadlineMs: 1_500 }));
  assert.match(kept.saveError, /ran out of time before its results were saved/);
  assert.equal(JSON.parse(kept.unsaved.payload).verdicts[0].itemId, 'i01');
  assert.equal(rows.ReviewFinding.length, 0);

  const second = testStore();
  const prepared = JSON.parse(await prepareReview(second.ctx, url, '', token));
  failing(second.ctx, { onRunUpdate: () => new Promise(() => undefined) });
  const started = Date.now();
  await assert.rejects(runReviewItems(second.ctx, prepared.run.id, ['i01'], token, { deadlineMs: 1_500 }), (error) => {
    assert.match(error.message, new RegExp(`^${STEP_TIMED_OUT} \\(.*model loaded\\)\\. Whatever it saved is kept\\.$`));
    return true;
  });
  assert.ok(Date.now() - started < 5_000);
  const trace = JSON.parse(await readArtifact(second.ctx, prepared.run.id, 'step-trace'));
  assert.equal(trace.state, 'finished');
  assert.match(trace.events.at(-1), /failed: The step did not finish in time/);
});

test('a database call that fails for a moment is repeated, the step still finishes, and its trace says what had to be repeated', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  let refusals = 2;
  failing(ctx, { onFullFindingSelect: () => (refusals-- > 0 ? refuses('HTTP Error 503')() : undefined) });
  output = [verdict('i01', 'warn')];
  const answer = JSON.parse(await runReviewItems(ctx, run.id, ['i01'], token));
  assert.equal(answer.unsaved, undefined);
  assert.deepEqual(answer.results.map((entry) => `${entry.itemId}:${entry.status}`), ['i01:warn']);
  assert.equal(rows.ReviewFinding.length, 1);
  const kept = JSON.parse(await readArtifact(ctx, run.id, 'step-trace-i01'));
  const events = kept.events.join('\n');
  assert.match(events, /database call "read the findings" failed after 0s \(HTTP Error 503\); trying again/);
  assert.match(events, /database calls: 2 repeated, 0 slow/);
  assert.match(kept.events.at(-1), /answered$/);
});

test('the verdicts of a step are written side by side, not one after the other', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  const data = ctx.getDataClient();
  let running = 0;
  let peak = 0;
  ctx.getDataClient = () => ({
    ...data,
    ReviewFinding: {
      ...data.ReviewFinding,
      select: (fields) => {
        const query = data.ReviewFinding.select(fields);
        // The read that comes before the write of one verdict selects four fields.
        if (fields.length !== 4) return query;
        const execute = query.execute.bind(query);
        query.execute = async () => {
          running++;
          peak = Math.max(peak, running);
          await new Promise((resolve) => setTimeout(resolve, 10));
          running--;
          return execute();
        };
        return query;
      },
    },
  });
  output = [verdict('i01', 'warn'), verdict('i02', 'fail'), verdict('i03', 'pass')];
  const answer = JSON.parse(await runReviewItems(ctx, run.id, ['i01', 'i02', 'i03'], token));
  assert.equal(peak, 3);
  assert.deepEqual(answer.results.map((entry) => `${entry.itemId}:${entry.status}`).sort(), ['i01:warn', 'i02:fail', 'i03:pass']);
  assert.equal(rows.ReviewFinding.length, 3);
});

test('results that a step handed back never replace a verdict that was written after they were produced', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  const result = (status, headline) => ({ itemId: 'i01', status, headline, evidence: '- **Column:** A[ID]', recommendation: '- Fix it.', fixable: true });
  const older = sealVerdicts(ctx, run.id, [result('fail', 'Produced a minute ago')], {}, new Date(Date.now() - 60_000));
  // A later run of the check finished and saved its verdict while the older results were still waiting to be saved.
  output = [verdict('i01', 'warn')];
  await runReviewItems(ctx, run.id, ['i01'], token);
  const skipped = JSON.parse(await saveReviewFindings(ctx, run.id, older.payload, older.seal));
  assert.equal(rows.ReviewFinding.find((row) => row.itemId === 'i01').status, 'warn', 'the later verdict stays');
  assert.deepEqual([skipped.saved, skipped.newer], [[], ['i01']]);
  assert.equal(skipped.results.find((entry) => entry.itemId === 'i01').status, 'warn');

  const fresh = sealVerdicts(ctx, run.id, [result('fail', 'Produced now')]);
  const written = JSON.parse(await saveReviewFindings(ctx, run.id, fresh.payload, fresh.seal));
  assert.equal(rows.ReviewFinding.find((row) => row.itemId === 'i01').status, 'fail');
  assert.deepEqual([written.saved, written.newer], [['i01'], []]);

  // Results sealed before they carried a time (by a server of an older version) are saved as they always were.
  const payload = JSON.stringify({ verdicts: [result('pass', 'From an older server')], diagnostics: {} });
  const key = createHmac('sha256', 'test-secret').update('smc.unsaved-verdicts.v1').digest();
  const seal = createHmac('sha256', key).update(`${run.id}\ntest-owner\n${payload}`).digest('hex');
  const legacy = JSON.parse(await saveReviewFindings(ctx, run.id, payload, seal));
  assert.equal(rows.ReviewFinding.find((row) => row.itemId === 'i01').status, 'pass');
  assert.deepEqual([legacy.saved, legacy.newer], [['i01'], []]);
});

test('saving the results that were handed back answers within its time even when the review cannot be read back, and says which results it saved', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  const sealed = sealVerdicts(ctx, run.id, [{ itemId: 'i01', status: 'warn', headline: 'Finding', evidence: '- **Column:** A[ID]', recommendation: '- Fix it.', fixable: true }]);
  failing(ctx, { onFullFindingSelect: hangs });
  const started = Date.now();
  const answer = JSON.parse(await saveReviewFindings(ctx, run.id, sealed.payload, sealed.seal, { readBackMs: 300 }));
  assert.ok(Date.now() - started < 3_000, 'it did not wait for the database that went quiet');
  assert.equal(answer.stateUnavailable, true);
  assert.deepEqual(answer.saved, ['i01']);
  assert.equal(rows.ReviewFinding.length, 1);
});

test('once the verdicts are saved, a database that goes quiet does not turn the step into a failure or hand the saved verdicts back', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  const data = ctx.getDataClient();
  // Everything about the sign-offs (withdrawing a tick, reading the review back) never answers.
  ctx.getDataClient = () => ({ ...data, ReviewSignoff: { ...data.ReviewSignoff, select: () => chain(() => new Promise(() => undefined)) } });
  output = [verdict('i01', 'warn')];
  const answer = JSON.parse(await runReviewItems(ctx, run.id, ['i01'], token, { deadlineMs: 5_500 }));
  assert.equal(answer.unsaved, undefined, 'the verdicts are in the database: nothing is handed back');
  assert.equal(answer.stateUnavailable, true);
  assert.equal(rows.ReviewFinding.length, 1);
  const events = JSON.parse(await readArtifact(ctx, run.id, 'step-trace')).events.join('\n');
  assert.match(events, /verdicts saved/);
  assert.match(events, /the review was not read back in time/);

  // A step that runs out of time during that tail is an ordinary timeout: the page finds the verdicts in the database.
  const second = testStore();
  const prepared = JSON.parse(await prepareReview(second.ctx, url, '', token));
  const secondData = second.ctx.getDataClient();
  second.ctx.getDataClient = () => ({ ...secondData, ReviewSignoff: { ...secondData.ReviewSignoff, select: () => chain(() => new Promise(() => undefined)) } });
  await assert.rejects(runReviewItems(second.ctx, prepared.run.id, ['i01'], token, { deadlineMs: 3_000 }), new RegExp(`${STEP_TIMED_OUT} \\(.*verdicts saved\\)`));
  assert.equal(second.rows.ReviewFinding.length, 1);
});

test('a database that cannot be read is not mistaken for a review that has no owner', async () => {
  const { ctx } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  const data = ctx.getDataClient();
  ctx.getDataClient = () => ({ ...data, AgentArtifact: { ...data.AgentArtifact, select: () => { throw new Error('HTTP Error 503'); } } });
  await assert.rejects(runReviewItems(ctx, run.id, ['i01'], token), /HTTP Error 503/);
  await assert.rejects(hostedState(ctx), /HTTP Error 503/);
});

test('the trace of a step that ended with an execution error is kept under a name of its own, and a clean step leaves none', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  const keptRows = () => rows.AgentArtifact.filter((row) => /^step-trace-/.test(row.name));
  output = [verdict('i01', 'warn')];
  await runReviewItems(ctx, run.id, ['i01'], token);
  assert.equal(keptRows().length, 0, 'a clean step leaves only the shared record');

  output = [];
  const failed = JSON.parse(await runReviewItems(ctx, run.id, ['i01', 'i02'], token));
  // i01 had a verdict, which an execution error does not replace (the next tests cover that); i02 never had one.
  assert.deepEqual(failed.results.map((entry) => `${entry.itemId}:${entry.status}`).sort(), ['i01:warn', 'i02:error']);
  const kept = JSON.parse(await readArtifact(ctx, run.id, 'step-trace-i01-i02'));
  assert.deepEqual(kept.items, ['i01', 'i02']);
  assert.equal(kept.state, 'finished');
  assert.match(kept.events.join('\n'), /agent finished: 0 of 2 verdicts, 2 without one/);

  // The next step replaces the shared record and leaves the kept one for whoever has to find out what went wrong.
  output = [verdict('i03', 'pass')];
  await runReviewItems(ctx, run.id, ['i03'], token);
  assert.deepEqual(JSON.parse(await readArtifact(ctx, run.id, 'step-trace')).items, ['i03']);
  assert.deepEqual(JSON.parse(await readArtifact(ctx, run.id, 'step-trace-i01-i02')).items, ['i01', 'i02']);

  // A step that fails outright keeps its trace too.
  modelAccess = 403;
  await assert.rejects(runReviewItems(ctx, run.id, ['i04'], token), /does not have access to this semantic model/);
  assert.match((JSON.parse(await readArtifact(ctx, run.id, 'step-trace-i04'))).events.at(-1), /failed: Your Microsoft account does not have access/);
});

test('the trace says how long the session token of the call still had, and nothing else about it', async () => {
  const { ctx } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  const now = Math.floor(Date.now() / 1000);
  const claims = { sub: '/tenants/test/users/test-owner', idtyp: 'fmi', iat: now - 3000, exp: now + 600 };
  const secret = 'signature-that-must-never-be-recorded';
  ctx.accessToken = `x.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.${secret}`;
  output = [verdict('i01', 'warn')];
  await runReviewItems(ctx, run.id, ['i01'], token);
  const trace = JSON.parse(await readArtifact(ctx, run.id, 'step-trace'));
  const event = trace.events.find((entry) => /session token/.test(entry));
  assert.match(event, /session token: (59\d|600) ?s left of 3600s/);
  assert.ok(!JSON.stringify(trace).includes(secret));
});

test('rejects invalid batches and never validates questions against an unsaved or different set', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  for (const ids of [[], ['i01', 'i01'], ['i01', 'i02', 'i03', 'i04'], ['i01', 'i57'], ['unknown'], ['i70', 'i71']]) {
    await assert.rejects(runReviewItems(ctx, run.id, ids, token));
  }
  await assert.rejects(runReviewItems(ctx, run.id, ['i71'], token), /question preparation/);
  output = [tool('record_validation_questions', { cases }), verdict('i70', 'pass')];
  const prepared = JSON.parse(await runReviewItems(ctx, run.id, ['i70'], token));
  assert.equal(prepared.questionsReady, true);
  output = [verdict('i71', 'pass')];
  await runReviewItems(ctx, run.id, ['i71'], token);
  const input = JSON.parse(requests.filter(({ target, init }) => target.includes('/responses?') && typeof JSON.parse(init.body).input === 'string').at(-1).init.body).input;
  assert.ok(input.includes(JSON.stringify(cases)));
  output = [tool('record_validation_questions', { cases }), verdict('i70', 'pass')];
  await runReviewItems(ctx, run.id, ['i70'], token);
  assert.equal(rows.ReviewFinding.find((finding) => finding.itemId === 'i71').status, 'error');
});

test('a complete summary requires all in-scope items and zero execution errors', async () => {
  const { ctx, rows } = testStore();
  const { run, sections } = JSON.parse(await prepareReview(ctx, url, '', token));
  for (const item of sections.flatMap((section) => section.items)) {
    rows.ReviewFinding.push({
      id: item.id, owner_id: 'test-owner', runId: run.id, itemId: item.id, status: 'pass',
      headline: 'Verified', evidence: '- **Fact:** Verified from the definition.', recommendation: '', fixable: false, updatedAt: new Date(),
    });
  }
  rows.ReviewFinding[0].status = 'error';
  await assert.rejects(summarizeReview(ctx, run.id), /Retry the failed checks/);
  rows.ReviewFinding[0].status = 'pass';
  output = [{ type: 'message', content: [{ type: 'output_text', text: '### Verdict\nAll recorded assessments were reviewed.' }] }];
  await summarizeReview(ctx, run.id);
  assert.equal(rows.ReviewRun[0].status, 'complete');
  assert.match(JSON.parse(await reviewReport(ctx, run.id)).markdown, /All recorded assessments/);
});

const itemsOf = (state) => state.sections.flatMap((section) => section.items);

test('a review can leave out the nice-to-have checks: they are not shown, scored or accepted, and including them again brings their results back', async () => {
  const { ctx, rows } = testStore();
  const prepared = JSON.parse(await prepareReview(ctx, url, '', token));
  const { run } = prepared;
  assert.deepEqual([itemsOf(prepared).length, prepared.scope], [61, { tiers: ['showstopper', 'important', 'nice'], skipped: {} }], 'a review runs every check unless it was given another scope');

  output = [verdict('i01', 'warn')];
  await runReviewItems(ctx, run.id, ['i01'], token);
  output = [verdict('i04', 'warn')];
  await runReviewItems(ctx, run.id, ['i04'], token);

  const narrowed = JSON.parse(await setReviewScope(ctx, run.id, 'important'));
  assert.deepEqual(narrowed.scope, { tiers: ['showstopper', 'important'], skipped: { nice: 18 } }, 'the showstoppers always run');
  assert.equal(itemsOf(narrowed).length, 43);
  assert.deepEqual(narrowed.results.map((result) => result.itemId), ['i01'], 'the result of a check that is left out is not shown');
  assert.ok(rows.ReviewFinding.some((row) => row.itemId === 'i04'), 'but it is kept');
  assert.equal(rows.ReviewRun[0].scope, 'showstopper,important');
  const { readiness } = narrowed.approval;
  assert.deepEqual([readiness.tiers.nice.total, readiness.tiers.nice.skipped, readiness.tiers.nice.max, readiness.missing], [0, 18, 0, 42], 'the nice-to-have checks are not scored, and not missing either');
  assert.match(readiness.caveats[0], /^18 checks were skipped by choice \(nice to have\)/);
  assert.equal(JSON.parse(await reviewState(ctx, run.id)).scope.skipped.nice, 18, 'the scope is part of the review, so a reload keeps it');

  await assert.rejects(runReviewItems(ctx, run.id, ['i04'], token), /out-of-scope/);
  await assert.rejects(itemDetails(ctx, run.id, 'i04'), /Run this checklist item/);
  await assert.rejects(setItemSignoff(ctx, run.id, 'i04', true), /out-of-scope/);

  const widened = JSON.parse(await setReviewScope(ctx, run.id, 'important,nice'));
  assert.deepEqual([widened.scope.skipped, itemsOf(widened).length, widened.results.map((result) => result.itemId).sort()], [{}, 61, ['i01', 'i04']], 'the result of the check is back');
  assert.equal(rows.ReviewRun[0].scope, '', 'every kind is the same as no scope');
  assert.equal(widened.approval.readiness.tiers.nice.skipped, undefined);
  assert.equal(JSON.parse(await setReviewScope(ctx, run.id, 'important,nice')).scope.tiers.length, 3, 'saying the same again changes nothing');

  await assert.rejects(setReviewScope(ctx, run.id, 'important,optional'), /Unknown kind of check: optional/);
  await assert.rejects(setReviewScope(ctx, run.id, 'x'.repeat(65)), /Choose which kinds of check to run/);
  const mandatory = JSON.parse(await setReviewScope(ctx, run.id, ''));
  assert.deepEqual([mandatory.scope.tiers, itemsOf(mandatory).length], [['showstopper'], 8], 'nothing chosen is only what decides whether the model can be enabled');
});

test('the summary and the report of a review that left checks out follow what is in scope and say so, and a summary written for another scope is written again', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  const narrowed = JSON.parse(await setReviewScope(ctx, run.id, 'important'));
  const finding = (itemId, status) => ({
    id: `${run.id}-${itemId}`, owner_id: 'test-owner', runId: run.id, itemId, status,
    headline: 'Verified', evidence: '- **Fact:** Verified from the definition.', recommendation: '', fixable: false, updatedAt: new Date(),
  });
  for (const item of itemsOf(narrowed)) rows.ReviewFinding.push(finding(item.id, 'pass'));
  // A check that was left out and had failed to finish must not hold the summary back, nor be counted in the report.
  rows.ReviewFinding.push(finding('i04', 'error'));
  output = [{ type: 'message', content: [{ type: 'output_text', text: '### Verdict\nEverything that was checked was reviewed.' }] }];
  await summarizeReview(ctx, run.id);
  assert.match(lastPrompt(), /the reviewer chose to skip some checks \(18 nice to have checks\).*never present them as missing/s);
  assert.equal(rows.ReviewRun[0].status, 'complete');
  const report = JSON.parse(await reviewReport(ctx, run.id));
  assert.match(report.markdown, /Nice to have checks \| skipped by choice \(18 checks\) \| 0 of 0/);
  assert.match(report.markdown, /18 checks were skipped by choice \(nice to have\)/);
  assert.doesNotMatch(report.markdown, /Execution errors: [1-9]/);

  // The summary says what was left out; once the scope changes it no longer describes the review.
  await setReviewScope(ctx, run.id, 'important,nice');
  assert.equal(rows.ReviewRun[0].status, 'partial');
  assert.match(JSON.parse(await reviewReport(ctx, run.id)).markdown, /Partial review[\s\S]*of 61 checks have results/);
  await assert.rejects(summarizeReview(ctx, run.id), /Retry the failed checks|Run all checklist items/);
});

test('verdicts that a step handed back before the choice of checks was narrowed are saved with the ones that stay, and the one that is left out stays hidden', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  const mine = (itemId) => ({ itemId, status: 'warn', headline: `Finding ${itemId}`, evidence: '- **Column:** A[ID]', recommendation: '- Fix it.', fixable: false });
  // i01 is an important check and i04 a nice-to-have one, and the choice is narrowed while the page still holds what the step handed back.
  const sealed = sealVerdicts(ctx, run.id, [mine('i01'), mine('i04')]);
  await setReviewScope(ctx, run.id, 'important');
  const answer = JSON.parse(await saveReviewFindings(ctx, run.id, sealed.payload, sealed.seal));
  assert.deepEqual([...answer.saved].sort(), ['i01', 'i04'], 'neither verdict is refused because of the other');
  assert.deepEqual(answer.results.map((result) => result.itemId), ['i01'], 'the one that is left out is not shown');
  assert.ok(rows.ReviewFinding.some((row) => row.itemId === 'i04'), 'but it is kept for when the check is included again');
  const unknown = sealVerdicts(ctx, run.id, [mine('i99')]);
  await assert.rejects(saveReviewFindings(ctx, run.id, unknown.payload, unknown.seal), /out-of-scope/, 'a check that is not in this review at all is still refused');
});

test('a summary that was written while the checks to run changed is not kept as the summary of the review', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  const narrowed = JSON.parse(await setReviewScope(ctx, run.id, 'important'));
  for (const item of itemsOf(narrowed)) {
    rows.ReviewFinding.push({
      id: `${run.id}-${item.id}`, owner_id: 'test-owner', runId: run.id, itemId: item.id, status: 'pass',
      headline: 'Verified', evidence: '- **Fact:** Verified from the definition.', recommendation: '', fixable: false, updatedAt: new Date(),
    });
  }
  output = [{ type: 'message', content: [{ type: 'output_text', text: '### Verdict\nEverything that was checked was reviewed.' }] }];
  const original = globalThis.fetch;
  // Another tab includes the nice-to-have checks while the agent writes the summary.
  globalThis.fetch = async (target, init) => {
    if (String(target).includes('/responses?')) await setReviewScope(ctx, run.id, 'important,nice');
    return original(target, init);
  };
  await assert.rejects(summarizeReview(ctx, run.id), /The checks to run changed while the summary was written/);
  assert.notEqual(rows.ReviewRun[0].status, 'complete', 'the review is not complete: checks of the new scope have no result');
  assert.equal(rows.ReviewRun[0].scope, '');
  assert.ok(!rows.AgentArtifact.some((row) => row.name === 'summary'), 'no summary was stored');
});

test('actionable findings carry the route of the change they ask for; a stale fixable flag on a user setting becomes a draft', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  output = [verdict('i01', 'pass'), verdict('i04', 'warn'), verdict('i13', 'warn')];
  await runReviewItems(ctx, run.id, ['i01', 'i04', 'i13'], token);
  output = [verdict('i30', 'fail')];
  await runReviewItems(ctx, run.id, ['i30'], token);
  output = [verdict('i78', 'warn')];
  await runReviewItems(ctx, run.id, ['i78'], token);
  // A review saved before routes existed may have marked a setting fixable.
  rows.ReviewFinding.find((row) => row.itemId === 'i30').fixable = true;
  const results = JSON.parse(await reviewState(ctx, run.id)).results;
  const shape = (id) => { const row = results.find((entry) => entry.itemId === id); return [row.route, row.fixable, row.draftable]; };
  assert.deepEqual(shape('i01'), [undefined, false, undefined], 'a check that passed has no route');
  assert.deepEqual(shape('i04'), ['process', false, false]);
  assert.deepEqual(shape('i13'), ['agent-editable', true, false]);
  assert.deepEqual(shape('i30'), ['user-config', false, true]);
  assert.deepEqual(shape('i78'), ['service-only', false, false]);
});

test('a setting the user configures gets a paste-ready draft instead of a diff, and a finding nothing can change is refused', async () => {
  const { ctx } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  await assert.rejects(previewReviewFix(ctx, run.id, 'i30'), /does not support a model-definition fix preview/, 'a check that was not run');
  output = [verdict('i30', 'fail')];
  await runReviewItems(ctx, run.id, ['i30'], token);
  const draft = { target: 'AI instructions', title: 'Starter AI instructions', text: 'When users ask about margin, use [Standard Margin].', steps: ['Open Prep data for AI', 'Paste the text'], warnings: [] };
  output = [tool('replace_in_model_file', { path: 'definition/tables/A.tmdl', old_str: 'summarizeBy: sum', new_str: 'summarizeBy: none' }), tool('propose_draft', draft)];
  const preview = JSON.parse(await previewReviewFix(ctx, run.id, 'i30'));
  assert.deepEqual(preview.draft, draft);
  assert.equal(preview.route, 'user-config');
  assert.deepEqual([preview.html, preview.patch, preview.zip], ['', '', ''], 'no diff, patch or ZIP for a draft');
  assert.equal(preview.noFix, '');
  output = [verdict('i78', 'warn')];
  await runReviewItems(ctx, run.id, ['i78'], token);
  await assert.rejects(previewReviewFix(ctx, run.id, 'i78'), /does not support a model-definition fix preview/);
  output = [verdict('i01', 'pass')];
  await runReviewItems(ctx, run.id, ['i01'], token);
  await assert.rejects(previewReviewFix(ctx, run.id, 'i01'), /does not support a model-definition fix preview/);
});

test('a model that was never refreshed: the page is told, the checks that need data are not run and say why, and they run once the model holds data', async () => {
  const base = globalThis.fetch;
  let processed = false;
  const refusal = { error: { code: 'DatasetExecuteQueriesError', 'pbi.error': { code: 'DatasetExecuteQueriesError', details: [{ code: 'DetailsMessage', detail: { type: 1, value: "The query referenced calculated table '<oii>A</oii>' which does not hold any data because it needs to be recalculated or refreshed." } }] } } };
  globalThis.fetch = async (target, init = {}) => {
    if (!String(target).endsWith('/executeQueries')) return base(target, init);
    requests.push({ target: String(target), init });
    return processed
      ? new Response(JSON.stringify({ results: [{ tables: [{ rows: [{ '[t0]': 360 }] }] }] }))
      : new Response(JSON.stringify(refusal), { status: 400 });
  };
  const { ctx } = testStore();
  const loaded = JSON.parse(await prepareReview(ctx, url, '', token));
  assert.deepEqual([loaded.dataState.state, loaded.dataState.table], ['unprocessed', 'A'], 'the page is told when the model is loaded');
  assert.match(JSON.parse(requests.find(({ target }) => target.endsWith('/executeQueries')).init.body).queries[0].query, /^EVALUATE ROW\("t0", COUNTROWS\('A'\)\)$/);
  const asked = () => requests.filter(({ target }) => target.includes('/responses?')).length;
  const before = asked();
  output = [verdict('i03', 'warn')];
  const empty = JSON.parse(await runReviewItems(ctx, loaded.run.id, ['i03'], token));
  const row = empty.results.find((entry) => entry.itemId === 'i03');
  assert.equal(row.status, 'error', 'an execution error, not a verdict on the model');
  assert.match(row.headline, /^Not run: the model holds no data yet/);
  assert.match(row.evidence, /table 'A' holds no data because it needs to be recalculated or refreshed/);
  assert.equal(asked(), before, 'the agent is not asked');
  output = [verdict('i01', 'warn')];
  const design = JSON.parse(await runReviewItems(ctx, loaded.run.id, ['i01'], token));
  assert.equal(design.results.find((entry) => entry.itemId === 'i01').status, 'warn', 'a check that reads the definition runs as usual');

  processed = true;
  output = [verdict('i03', 'warn')];
  const refreshed = JSON.parse(await runReviewItems(ctx, loaded.run.id, ['i03'], token));
  assert.equal(refreshed.results.find((entry) => entry.itemId === 'i03').status, 'warn', 'once the model holds data the check runs');
  assert.equal(refreshed.dataState.state, 'ok', 'and the page is told');
  globalThis.fetch = base;
});

test('a fix preview shows the diff of the proposal that Improve lists, made on a copy, and offers nothing to download: a change is exported from Improve', async () => {
  const { ctx } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  output = [verdict('i13', 'warn')];
  await runReviewItems(ctx, run.id, ['i13'], token);
  output = [
    tool('replace_in_model_file', { path: 'definition/tables/A.tmdl', old_str: 'summarizeBy: sum', new_str: 'summarizeBy: none' }),
    tool('finish_proposal', { summary: 'Do not sum IDs', warnings: [] }),
  ];
  const preview = JSON.parse(await previewReviewFix(ctx, run.id, 'i13'));
  assert.match(preview.html, /summarizeBy: none/);
  assert.deepEqual([preview.patch, preview.zip], ['', ''], 'pages built before still read both fields; nothing is offered to download');
  assert.equal(preview.route, 'agent-editable');
  assert.equal(preview.draft, undefined);
  assert.ok(preview.proposalId);
  assert.equal(preview.reused, false);
  const { state } = JSON.parse(await improveState(ctx, run.id));
  assert.deepEqual(state.proposals.map((proposal) => proposal.id), [preview.proposalId], 'the Improve page has the same proposal, to apply or export');
  output = [];
  const reused = JSON.parse(await previewReviewFix(ctx, run.id, 'i13'));
  assert.equal(reused.reused, true);
  assert.equal(reused.proposalId, preview.proposalId);
  assert.equal(reused.revision, preview.revision);
  assert.equal(reused.html, preview.html);
  assert.match(modelText, /summarizeBy: sum/);
  assert.ok(requests.every(({ target }) => !/updateDefinition|refresh|refreshes/.test(target)));
});

test('the verified answers that Power BI exports are kept next to the definition, never in it, and reach the agent of the checks that need them', async () => {
  verifiedExport = JSON.stringify({
    contractVersion: 1,
    verifiedAnswers: [{ verifiedAnswerId: 'a1', daxQuery: 'EVALUATE ROW("v", [Total])', questions: ['What is the total?', 'Show the total'], status: 'translated', error: null, filters: [] }],
  });
  const { ctx } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  const kept = JSON.parse(await readArtifact(ctx, run.id, 'copilot-service'));
  assert.deepEqual([kept.state, kept.verifiedAnswers.length, kept.verifiedAnswers[0].questions], ['read', 1, ['What is the total?', 'Show the total']]);
  const snapshot = await loadSnapshot(ctx, run.id, undefined, true);
  assert.deepEqual([...snapshot.files.keys()], ['definition/tables/A.tmdl'], 'the definition is what Fabric returned and nothing else');
  assert.equal(snapshot.service.verifiedAnswers[0].id, 'a1');
  assert.equal((await loadSnapshot(ctx, run.id)).service, undefined, 'a caller that does not need it does not read it');
  assert.ok(requests.some(({ init }) => /ExportVerifiedAnswers/.test(String(init.body))), 'Power BI was asked');
  output = [verdict('i24', 'pass')];
  await runReviewItems(ctx, run.id, ['i24'], token);
  assert.match(lastPrompt(), /- Verified answers: 1 configured \(0 read from the definition, 1 from Power BI's own export/);
  assert.match(lastPrompt(), /"What is the total\?"; "Show the total"/);
  assert.match(lastPrompt(), /DAX query of the visual .*`EVALUATE ROW\("v", \[Total\]\)`/);
});

test('a Power BI that cannot export the verified answers does not stop the model from loading, and the agent is told that they could not be read', async () => {
  const { ctx } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  const kept = JSON.parse(await readArtifact(ctx, run.id, 'copilot-service'));
  assert.deepEqual([kept.state, kept.verifiedAnswers, kept.reason], ['unavailable', [], 'Power BI MCP: The export of the verified answers is not available in this test.']);
  output = [verdict('i24', 'warn')];
  await runReviewItems(ctx, run.id, ['i24'], token);
  assert.match(lastPrompt(), /- Verified answers: COULD NOT BE READ\. .*could not be read \(Power BI MCP: The export of the verified answers is not available in this test\.\)/);
  assert.ok(!/- Verified answers: none/.test(lastPrompt()));
});

test('a block of two minutes on Power BI is not waited for by the page: the step that needs the verified answers asks again, and keeps the answers for the next one', async () => {
  const { ctx } = testStore();
  mcpBlockedUntil = Date.now() + 120_000;
  const started = Date.now();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  assert.ok(Date.now() - started < 10_000, 'the page does not wait for a block of two minutes');
  const first = JSON.parse(await readArtifact(ctx, run.id, 'copilot-service'));
  assert.equal(first.state, 'unavailable');
  assert.match(first.reason, /blocked by the upstream service until/);

  // A minute or two later: the block is over (the moment it named has passed), and Power BI has one answer.
  mcpBlockedUntil = undefined;
  await writeArtifact(ctx, run.id, 'copilot-service', JSON.stringify({ ...first, reason: first.reason.replace(/until: .*? \(UTC\)/, `until: ${blockedWords(Date.now() - 60_000)} (UTC)`) }));
  verifiedExport = JSON.stringify({
    contractVersion: 1,
    verifiedAnswers: [{ verifiedAnswerId: 'a1', daxQuery: 'EVALUATE ROW("v", [Total])', questions: ['What is the total?'], status: 'translated', error: null, filters: [] }],
  });
  const exports = () => requests.filter(({ init }) => /ExportVerifiedAnswers/.test(String(init.body))).length;
  output = [verdict('i01', 'pass')];
  await runReviewItems(ctx, run.id, ['i01'], token);
  assert.equal(JSON.parse(await readArtifact(ctx, run.id, 'copilot-service')).state, 'unavailable', 'a check that does not read the verified answers does not ask for them');
  assert.equal(exports(), 0);

  output = [verdict('i24', 'pass')];
  await runReviewItems(ctx, run.id, ['i24'], token);
  assert.match(lastPrompt(), /- Verified answers: 1 configured \(0 read from the definition, 1 from Power BI's own export/, 'the agent is told the truth, not that they could not be read');
  const kept = JSON.parse(await readArtifact(ctx, run.id, 'copilot-service'));
  assert.deepEqual([kept.state, kept.verifiedAnswers.length], ['read', 1]);
  assert.equal(exports(), 1);
  assert.match(JSON.parse(await readArtifact(ctx, run.id, 'step-trace')).events.join('\n'), /the verified answers, which could not be read when the model was loaded, were read now \(1\)/);

  output = [verdict('i25', 'warn')];
  await runReviewItems(ctx, run.id, ['i25'], token);
  assert.equal(exports(), 1, 'the next step uses what was kept and does not ask again');
  assert.match(lastPrompt(), /- Verified answers: 1 configured/);
});

test('steps of one review that run at the same time ask Power BI for the verified answers once, and leave the stored copy whole', async () => {
  const { ctx } = testStore();
  mcpBlockedUntil = Date.now() + 120_000;
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  const first = JSON.parse(await readArtifact(ctx, run.id, 'copilot-service'));
  assert.equal(first.state, 'unavailable');
  mcpBlockedUntil = undefined;
  await writeArtifact(ctx, run.id, 'copilot-service', JSON.stringify({ ...first, reason: first.reason.replace(/until: .*? \(UTC\)/, `until: ${blockedWords(Date.now() - 60_000)} (UTC)`) }));
  verifiedExport = JSON.stringify({
    contractVersion: 1,
    verifiedAnswers: [{ verifiedAnswerId: 'a1', daxQuery: 'EVALUATE ROW("v", [Total])', questions: ['What is the total?'], status: 'translated', error: null, filters: [] }],
  });
  const exports = () => requests.filter(({ init }) => /ExportVerifiedAnswers/.test(String(init.body))).length;
  output = [verdict('i24', 'pass'), verdict('i25', 'pass')];
  // Two steps that both need the answers begin together, as when the page runs two steps at a time.
  const [one, two] = await Promise.all([runReviewItems(ctx, run.id, ['i24'], token), runReviewItems(ctx, run.id, ['i25'], token)]);
  assert.deepEqual([JSON.parse(one).errors, JSON.parse(two).errors], [{}, {}]);
  assert.equal(exports(), 1, 'the second step takes the reading of the first instead of asking Power BI again');
  const kept = JSON.parse(await readArtifact(ctx, run.id, 'copilot-service'));
  assert.deepEqual([kept.state, kept.verifiedAnswers.length], ['read', 1], 'the stored copy can be read, and says what Power BI said');
  const traces = await Promise.all(['step-trace', 'step-trace-i24', 'step-trace-i25'].map((name) => readArtifact(ctx, run.id, name).catch(() => '')));
  assert.match(traces.join('\n'), /were read by another step \(1\)/);
});

test('a block that ends within seconds is waited for while the model loads, and a block that is still on is not asked about by a step', async () => {
  const { ctx } = testStore();
  verifiedExport = JSON.stringify({ contractVersion: 1, verifiedAnswers: [] });
  mcpBlockedUntil = Date.now() + 1_000;
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  const kept = JSON.parse(await readArtifact(ctx, run.id, 'copilot-service'));
  assert.deepEqual([kept.state, kept.verifiedAnswers], ['read', []], 'a few seconds of block do not leave the model without an answer');

  // A review whose stored reading says that Power BI is blocked for two minutes: a step that needs the answers leaves Power BI alone and says so.
  const second = testStore();
  const loaded = JSON.parse(await prepareReview(second.ctx, url, '', token));
  const reason = `Streamable HTTP error: Error POSTing to endpoint: {"error":{"code":-32002,"message":"Request is blocked by the upstream service until: ${blockedWords(Date.now() + 120_000)} (UTC)"}}`;
  await writeArtifact(second.ctx, loaded.run.id, 'copilot-service', JSON.stringify({ state: 'unavailable', reason, verifiedAnswers: [], at: new Date().toISOString() }));
  const before = requests.filter(({ init }) => /ExportVerifiedAnswers/.test(String(init.body))).length;
  output = [verdict('i24', 'warn')];
  await runReviewItems(second.ctx, loaded.run.id, ['i24'], token);
  assert.equal(requests.filter(({ init }) => /ExportVerifiedAnswers/.test(String(init.body))).length, before, 'Power BI is not asked while it blocks');
  assert.match(lastPrompt(), /- Verified answers: COULD NOT BE READ\. .*blocked by the upstream service until/);
  assert.match(JSON.parse(await readArtifact(second.ctx, loaded.run.id, 'step-trace')).events.join('\n'), /the verified answers could still not be read: Power BI blocks the export until \d\d:\d\d:\d\d UTC/);
});

test('a review that was loaded before the app read the verified answers says that it did not, instead of saying that there are none', async () => {
  const { ctx, rows } = testStore();
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  rows.AgentArtifact.splice(0, rows.AgentArtifact.length, ...rows.AgentArtifact.filter((row) => row.name !== 'copilot-service'));
  output = [verdict('i24', 'warn')];
  await runReviewItems(ctx, run.id, ['i24'], token);
  assert.match(lastPrompt(), /- Verified answers: COULD NOT BE READ\. .*was not read for this review/);
});

test('the report-level measures of the connected reports are collected before the agent starts and reach the prompt of i14 only', async () => {
  const { ctx } = testStore();
  const reportId = '00000000-0000-0000-0000-0000000000aa';
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64');
  const base = globalThis.fetch;
  globalThis.fetch = async (target, init = {}) => {
    const text = String(target);
    if (text.includes('/items?type=Report')) return new Response(JSON.stringify({ value: [{ id: reportId, displayName: 'Plant dashboard' }] }));
    if (text.endsWith(`/items/${reportId}/getDefinition`)) {
      return new Response(JSON.stringify({ definition: { parts: [
        { path: 'definition.pbir', payloadType: 'InlineBase64', payload: encode({ datasetReference: { byConnection: { connectionString: 'Data Source=x;semanticmodelid=00000000-0000-0000-0000-000000000002' } } }) },
        { path: 'definition/reportExtensions.json', payloadType: 'InlineBase64', payload: encode({ entities: [{ name: 'A', measures: [{ name: 'Report Only Margin', dataType: 'Double', expression: 'SUM(A[ID])' }] }] }) },
      ] } }));
    }
    return base(target, init);
  };
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  output = [verdict('i14', 'fail')];
  const result = JSON.parse(await runReviewItems(ctx, run.id, ['i14'], token));
  assert.equal(result.results.find((entry) => entry.itemId === 'i14').status, 'fail');
  assert.match(lastPrompt(), /Report Only Margin/);
  assert.match(lastPrompt(), /Plant dashboard/);
  output = [verdict('i13', 'warn')];
  await runReviewItems(ctx, run.id, ['i13'], token);
  assert.ok(!lastPrompt().includes('Report Only Margin'), 'only the check that needs the scan carries it');
});

test('a step whose report exports Fabric refuses because its capacity is over its limits ends before the agent is asked, with execution errors and the news for the page', async (t) => {
  definitionPolling.pauseMs = 1;
  t.after(() => { definitionPolling.pauseMs = 1000; });
  const { ctx } = testStore();
  const reportId = '00000000-0000-0000-0000-0000000000aa';
  const operation = 'https://wabi-west-us3-a-primary-redirect.analysis.windows.net/v1/operations/op-9';
  const base = globalThis.fetch;
  globalThis.fetch = async (target, init = {}) => {
    const text = String(target);
    if (text.includes('/items?type=Report')) return new Response(JSON.stringify({ value: [{ id: reportId, displayName: 'Plant dashboard' }] }));
    if (text.endsWith(`/items/${reportId}/getDefinition`)) return new Response('', { status: 202, headers: { location: operation } });
    if (text === operation) return new Response(JSON.stringify({ status: 'Failed', error: { errorCode: 'PFE_FABRIC_THROTTLED', message: FABRIC_REFUSAL } }));
    return base(target, init);
  };
  const { run } = JSON.parse(await prepareReview(ctx, url, '', token));
  const before = requests.length;
  // What the agent would record when it cannot read the reports, as its guidance tells it to.
  output = [verdict('i14', 'warn')];
  const answer = JSON.parse(await runReviewItems(ctx, run.id, ['i14'], token));
  assert.equal(answer.capacityLimited, true);
  assert.deepEqual(answer.results.map((entry) => [entry.itemId, entry.status]), [['i14', 'error']], 'a warning that rests on nothing is not saved');
  assert.equal(answer.errors.i14, CAPACITY_LIMIT_TEXT);
  assert.equal(requests.slice(before).filter(({ target }) => target.includes('/responses?') || target.includes('/conversations?')).length, 0, 'the agent was not asked');
  const events = JSON.parse(await readArtifact(ctx, run.id, 'step-trace')).events.join('\n');
  assert.match(events, /Fabric refused to export a report because the capacity is over its limits: the step stops/);
  assert.match(events, /Fabric refused the requests of this step because the capacity is over its limits: the checks without a verdict are execution errors/);
});

test('a Data Agent whose export Fabric refuses because its capacity is over its limits is told as that, not as a permission problem', async () => {
  const { ctx } = testStore();
  const agentId = '00000000-0000-0000-0000-0000000000dd';
  const agentUrl = `https://app.fabric.microsoft.com/groups/00000000-0000-0000-0000-000000000001/aiskills/${agentId}`;
  const base = globalThis.fetch;
  const answers = (status, body) => { globalThis.fetch = async (target, init = {}) => (String(target).endsWith(`/items/${agentId}/getDefinition`) ? new Response(body, { status }) : base(target, init)); };
  for (const status of [400, 429, 503]) {
    answers(status, JSON.stringify({ errorCode: 'CapacityLimitExceeded', message: FABRIC_REFUSAL }));
    await assert.rejects(prepareReview(ctx, url, agentUrl, token), { message: CAPACITY_LIMIT_TEXT }, String(status));
  }
  answers(403, '{}');
  await assert.rejects(prepareReview(ctx, url, agentUrl, token), /Data Agent definition not readable \(403\)\. The signed-in user needs Read\+Write on the Data Agent\./);
  answers(500, 'Internal error');
  await assert.rejects(prepareReview(ctx, url, agentUrl, token), /Data Agent definition not readable \(500\)\./);
});

test('the Git connection and the findings recorded so far are collected for the Data Agent checks that need them', async () => {
  const { ctx } = testStore();
  const agentId = '00000000-0000-0000-0000-0000000000dd';
  const agentUrl = `https://app.fabric.microsoft.com/groups/00000000-0000-0000-0000-000000000001/aiskills/${agentId}`;
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64');
  const gitCalls = [];
  const base = globalThis.fetch;
  globalThis.fetch = async (target, init = {}) => {
    const text = String(target);
    if (text.endsWith(`/items/${agentId}/getDefinition`)) {
      return new Response(JSON.stringify({ definition: { parts: [
        { path: 'Files/Config/data_agent.json', payloadType: 'InlineBase64', payload: encode({ schema: 'dataAgent' }) },
        { path: 'Files/Config/draft/stage_config.json', payloadType: 'InlineBase64', payload: encode({ aiInstructions: 'Answer in short sentences.' }) },
      ] } }));
    }
    if (text.endsWith('/git/connection')) {
      gitCalls.push(text);
      return new Response(JSON.stringify({
        gitConnectionState: 'ConnectedAndInitialized',
        gitProviderDetails: { gitProviderType: 'AzureDevOps', organizationName: 'contoso', projectName: 'bi', repositoryName: 'models', branchName: 'main' },
      }));
    }
    return base(target, init);
  };
  const { run, sections } = JSON.parse(await prepareReview(ctx, url, agentUrl, token));
  assert.ok(sections.flatMap((section) => section.items).some((item) => item.id === 'i54'), 'a Data Agent adds its checks to the review');

  output = [verdict('i54', 'pass')];
  await runReviewItems(ctx, run.id, ['i54'], token);
  assert.deepEqual(gitCalls, ['https://api.fabric.microsoft.com/v1/workspaces/00000000-0000-0000-0000-000000000001/git/connection'], 'one workspace is read once');
  assert.match(lastPrompt(), /AzureDevOps, contoso\/bi\/models, branch main/);
  assert.match(lastPrompt(), /Deployment pipelines: not readable/);

  output = [verdict('i40', 'fail')];
  await runReviewItems(ctx, run.id, ['i40'], token);
  assert.ok(!/AzureDevOps/.test(lastPrompt()), 'the Git connection is only read for the check that needs it');
  assert.equal(gitCalls.length, 1);

  output = [verdict('i47', 'pass')];
  await runReviewItems(ctx, run.id, ['i47'], token);
  assert.match(lastPrompt(), /i40 warn: Finding i40/, 'a check that is nice to have is recorded as a warning at most');
  assert.match(lastPrompt(), /2 checks recorded: 1 pass, 1 warn, 0 fail/);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testStore, userToken } from './helpers/store.mjs';
import { CAPACITY_LIMIT_TEXT, CAPACITY_TAG, CapacityLimitError, QUERY_BLOCK_TAG, QUERY_BLOCK_TEXT, QueryBlockedError, isCapacityLimit, isQueryBlock, refusalTag } from '../dist/core/capacity.js';
import { publicError } from '../dist/errors.js';
import { capacityCheck, SLOW_AFTER_MS } from '../dist/capacity.js';

const FABRIC = "Unable to complete the action because your organization's Fabric compute capacity has exceeded its limits. Try again later.";
const WORKSPACE = '00000000-0000-0000-0000-000000000001';
const MODEL = '00000000-0000-0000-0000-000000000002';
const modelUrl = `https://app.fabric.microsoft.com/groups/${WORKSPACE}/semanticmodels/${MODEL}`;
const token = userToken();

test("Fabric's own words for a capacity that is over its limits are recognised in the shapes they arrive in, and nothing else is", () => {
  for (const text of [
    FABRIC, `Power BI MCP: ${FABRIC}`, 'The model could not be loaded: reaching capacity limits.',
    '{"error":{"code":"CapacityLimitExceeded","message":"The request was rejected."}}', "Your organizations Fabric capacity has exceeded its limits.",
    // What exporting the definition of a model answered on 2026-11-12 (the REST API names the code and says the words too; either is enough).
    `getDefinition failed: {"errorCode":"PFE_FABRIC_THROTTLED","message":"Dataset Workload failed to export the dataset with dataset id ${MODEL}. ${FABRIC}\\r\\n","isRetriable":false}`,
    'getDefinition failed: {"errorCode":"PFE_FABRIC_THROTTLED","message":"The request was rejected."}',
  ]) assert.equal(isCapacityLimit(text), true, text);
  for (const text of [
    'Premium capacity connection health issue', 'The Fabric capacity that hosts this model is paused.', 'The query exceeded the memory limit of the model.',
    "Column 'Capacity' cannot be found; no limits were exceeded.", 'Request timed out after 245000ms', '',
  ]) assert.equal(isCapacityLimit(text), false, text);
  assert.equal(isCapacityLimit(new Error(FABRIC)), true);
  assert.equal(isCapacityLimit(undefined), false);
  assert.equal(isCapacityLimit(7), false);
});

test('the text that the app shows is itself recognised, fits where it is kept whole and says what to do', () => {
  assert.equal(isCapacityLimit(CAPACITY_LIMIT_TEXT), true);
  assert.equal(isCapacityLimit(new CapacityLimitError()), true);
  assert.equal(new CapacityLimitError().message, CAPACITY_LIMIT_TEXT);
  assert.equal(new CapacityLimitError().name, 'CapacityLimitError');
  // A verdict keeps 300 characters of its reason, and a result 300 of its hint.
  assert.ok(CAPACITY_LIMIT_TEXT.length < 300, `${CAPACITY_LIMIT_TEXT.length} characters`);
  assert.match(CAPACITY_LIMIT_TEXT, /recovers by itself/);
  assert.match(CAPACITY_LIMIT_TEXT, /scale it up/);
  assert.equal(CAPACITY_TAG, 'capacity-limit');
});

test('a block of the account by Power BI is recognised in the shapes it arrives in, told apart from a capacity that is over its limits, and worded for waiting', () => {
  const real = 'Streamable HTTP error: Error POSTing to endpoint: {"error":{"code":-32002,"message":"Request is blocked by the upstream service until: 11/20/2026 8:20:58 PM (UTC)","data":{"errorCode":"RequestBlocked"}},"jsonrpc":"2.0","id":0}';
  for (const text of [real, 'Request is blocked by the upstream service until: 11/20/2026 8:20:58 PM (UTC)', '{"errorCode":"RequestBlocked"}', QUERY_BLOCK_TEXT]) assert.equal(isQueryBlock(text), true, text);
  assert.equal(isQueryBlock(new Error(real)), true);
  for (const text of [FABRIC, CAPACITY_LIMIT_TEXT, 'Request timed out after 245000ms', 'Streamable HTTP error: Error POSTing to endpoint: {"Message":"An error has occurred."}', 'The column Blocked was not found.', '']) {
    assert.equal(isQueryBlock(text), false, text);
  }
  assert.equal(isQueryBlock(undefined), false);
  assert.equal(isCapacityLimit(real), false, 'not the capacity: nobody can scale anything up');
  assert.equal(isCapacityLimit(QUERY_BLOCK_TEXT), false);

  const error = new QueryBlockedError();
  assert.deepEqual([error.message, error.name, error instanceof CapacityLimitError, new CapacityLimitError().message], [QUERY_BLOCK_TEXT, 'QueryBlockedError', true, CAPACITY_LIMIT_TEXT], 'it stops a run as the capacity does, with its own words');
  assert.deepEqual([refusalTag(error), refusalTag(new CapacityLimitError()), QUERY_BLOCK_TAG, CAPACITY_TAG], [QUERY_BLOCK_TAG, CAPACITY_TAG, 'query-blocked', 'capacity-limit']);
  // A verdict keeps 300 characters of its reason, and a result 300 of its hint.
  assert.ok(QUERY_BLOCK_TEXT.length < 300, `${QUERY_BLOCK_TEXT.length} characters`);
  assert.match(QUERY_BLOCK_TEXT, /lifts by itself/);
  assert.match(QUERY_BLOCK_TEXT, /Do not start another review or evaluation/);
  assert.doesNotMatch(QUERY_BLOCK_TEXT, /scale/, 'no administrator can help');
});

test("an error in Fabric's words reaches the page in the app's, ahead of the text for a capacity that is paused", () => {
  assert.equal(publicError(new Error(FABRIC)), CAPACITY_LIMIT_TEXT);
  assert.equal(publicError(new Error(`Power BI MCP: ${FABRIC}`)), CAPACITY_LIMIT_TEXT);
  assert.equal(publicError(new Error(`The capacity may be paused or suspended. ${FABRIC}`)), CAPACITY_LIMIT_TEXT);
  assert.equal(publicError(new CapacityLimitError()), CAPACITY_LIMIT_TEXT);
  assert.match(publicError(new Error('Premium capacity connection health issue')), /paused or not reachable/);
  assert.equal(publicError(new Error('The column was not found.')), 'The column was not found.');
});

/** What the probe sends and gets, with a clock that moves by `elapsed` for each request. */
function probe(answer, { elapsed = 400 } = {}) {
  const calls = [];
  let now = 10_000;
  const deps = {
    now: () => now,
    fetch: async (url, init) => {
      calls.push({ url: String(url), init });
      now += elapsed;
      if (typeof answer === 'function') return answer();
      return answer;
    },
  };
  return { calls, deps };
}
const check = async (deps, url = modelUrl, userTokenValue = token) => JSON.parse(await capacityCheck(testStore().ctx, url, userTokenValue, deps));
const refused = () => new Response(JSON.stringify({ error: { code: 'DatasetExecuteQueriesError', 'pbi.error': { code: 'DatasetExecuteQueriesError', details: [{ detail: { value: FABRIC } }] } } }), { status: 400 });

test('the probe asks Power BI, as the signed-in person, for a query that reads nothing, and says that the capacity answered at once', async () => {
  const { calls, deps } = probe(new Response('{"results":[{"tables":[{"rows":[{"[ok]":1}]}]}]}', { status: 200 }));
  assert.deepEqual(await check(deps), { state: 'ok', ms: 400 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `https://api.powerbi.com/v1.0/myorg/groups/${WORKSPACE}/datasets/${MODEL}/executeQueries`);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.Authorization, `Bearer ${token}`);
  assert.deepEqual(JSON.parse(calls[0].init.body).queries, [{ query: 'EVALUATE ROW("ok", 1)' }]);
  assert.ok(calls[0].init.signal instanceof AbortSignal, 'the wait is bounded');
});

test('Fabric telling that the capacity is over its limits is the one certain sign, whatever the status of the answer', async () => {
  for (const status of [400, 429, 503]) {
    const { deps } = probe(new Response(FABRIC, { status }), { elapsed: 4_200 });
    assert.deepEqual(await check(deps), { state: 'limited', ms: 4_200, reason: CAPACITY_LIMIT_TEXT });
  }
  const { deps } = probe(refused());
  assert.equal((await check(deps)).state, 'limited');
});

test('a capacity that answers late, or not at all in time, is slow: advice, never a refusal', async () => {
  const late = probe(new Response('{"results":[]}', { status: 200 }), { elapsed: SLOW_AFTER_MS });
  assert.deepEqual(await check(late.deps), { state: 'slow', ms: SLOW_AFTER_MS, reason: 'Power BI took a long time to answer a query that reads nothing.' });
  const justInTime = probe(new Response('{"results":[]}', { status: 200 }), { elapsed: SLOW_AFTER_MS - 1 });
  assert.equal((await check(justInTime.deps)).state, 'ok');
  const silent = probe(() => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); }, { elapsed: 28_000 });
  assert.deepEqual(await check(silent.deps), { state: 'slow', ms: 28_000, reason: 'Power BI did not answer within 28 s.' });
});

test('another answer of Power BI (no Build permission, a model that is gone) says nothing about the capacity', async () => {
  for (const status of [401, 403, 404, 500]) {
    const { deps } = probe(new Response('{"error":{"code":"PowerBINotAuthorizedException"}}', { status }));
    assert.deepEqual(await check(deps), { state: 'unknown', ms: 400, reason: `Power BI answered HTTP ${status}.` });
  }
  const unreadable = probe(() => ({ ok: false, status: 502, text: async () => { throw new Error('socket closed'); } }));
  assert.equal((await check(unreadable.deps)).state, 'unknown');
});

test('the probe proves who asks and what is asked before it sends anything, and never returns the token', async () => {
  const never = probe(new Response('{}'));
  await assert.rejects(capacityCheck(testStore().ctx, modelUrl, 'not-a-token', never.deps), /Sign in again/);
  await assert.rejects(capacityCheck(testStore().ctx, modelUrl, userToken({ aud: 'https://example.com' }), never.deps), /different service/);
  await assert.rejects(capacityCheck(testStore().ctx, modelUrl, userToken({ tid: '99999999-9999-4999-8999-999999999999' }), never.deps), /different tenant/);
  await assert.rejects(capacityCheck(testStore().ctx, modelUrl, userToken({ appid: '99999999-9999-4999-8999-999999999999' }), never.deps), /not issued to this app/);
  await assert.rejects(capacityCheck(testStore().ctx, '', token, never.deps), /Select a semantic model first/);
  await assert.rejects(capacityCheck(testStore().ctx, `${modelUrl}/${'x'.repeat(2100)}`, token, never.deps), /Select a semantic model first/);
  await assert.rejects(capacityCheck(testStore().ctx, 'https://example.com/groups/a/b', token, never.deps), /Power BI or Fabric portal URL/);
  await assert.rejects(capacityCheck(testStore().ctx, 'https://app.fabric.microsoft.com/groups/x', token, never.deps), /Could not find/);
  assert.equal(never.calls.length, 0, 'nothing was sent');
  const { ctx } = testStore();
  delete ctx.Secrets.USER_AUTH_CLIENT_ID;
  await assert.rejects(capacityCheck(ctx, modelUrl, token, never.deps), /sign-in is not configured/);
  const ok = probe(new Response('{}', { status: 200 }));
  assert.ok(!(await capacityCheck(testStore().ctx, modelUrl, token, ok.deps)).includes(token));
});

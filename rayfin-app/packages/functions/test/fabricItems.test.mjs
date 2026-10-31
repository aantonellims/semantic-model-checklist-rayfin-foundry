import { afterEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { listDataAgents, listSemanticModels, listWorkspaces, requireGuid } from '../dist/fabricItems.js';
import { dataAgentChoices, semanticModelChoices, workspaceChoices } from '../dist/pickers.js';
import { testStore, userToken } from './helpers/store.mjs';

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });
const guid = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const page = (rows, continuationToken) => new Response(JSON.stringify({ value: rows, ...(continuationToken ? { continuationToken } : {}) }));
const WS = guid(900);

test('workspaces are listed with the caller token, paged, deduplicated and sorted without case sensitivity', async () => {
  const urls = [];
  globalThis.fetch = async (url, init) => {
    urls.push({ url: String(url), auth: new Headers(init.headers).get('Authorization') });
    return String(url).includes('continuationToken=next%2Fpage')
      ? page([{ id: guid(3), displayName: 'alpha' }, { id: guid(1), displayName: 'Zulu' }, { id: guid(1), displayName: 'Zulu duplicate' }])
      : page([{ id: guid(2), displayName: 'Bravo' }, { id: 'not-a-guid', displayName: 'Bad id' }, { id: guid(4), displayName: '   ' }, null, 'junk'], 'next/page');
  };
  const result = await listWorkspaces('user-token');
  assert.deepEqual(result.items.map((item) => item.name), ['alpha', 'Bravo', 'Zulu duplicate']);
  assert.equal(result.truncated, false);
  assert.equal(urls.length, 2);
  assert.ok(urls.every(({ auth }) => auth === 'Bearer user-token'));
  assert.equal(urls[0].url, 'https://api.fabric.microsoft.com/v1/workspaces');
});

test('listing stops at one thousand items and says so', async () => {
  let call = 0;
  globalThis.fetch = async () => {
    call++;
    const rows = Array.from({ length: 400 }, (_, i) => ({ id: guid(call * 1000 + i), displayName: `Workspace ${call}-${String(i).padStart(3, '0')}` }));
    return page(rows, 'more');
  };
  const result = await listWorkspaces('user-token');
  assert.equal(result.items.length, 1000);
  assert.equal(result.truncated, true);
  assert.equal(call, 3);
});

test('models and Data Agents are listed per workspace and the workspace id is validated before any request', async () => {
  const urls = [];
  globalThis.fetch = async (url) => { urls.push(String(url)); return page([{ id: guid(7), displayName: 'Model' }]); };
  assert.deepEqual((await listSemanticModels('t', WS)).items, [{ id: guid(7), name: 'Model' }]);
  assert.deepEqual((await listDataAgents('t', WS.toUpperCase())).items, [{ id: guid(7), name: 'Model' }]);
  assert.deepEqual(urls, [
    `https://api.fabric.microsoft.com/v1/workspaces/${WS}/semanticModels`,
    `https://api.fabric.microsoft.com/v1/workspaces/${WS}/items?type=DataAgent`,
  ]);
  for (const bad of ['', 'x', `${WS}/../other`, `${WS}?x=1`, null, 42]) {
    await assert.rejects(listSemanticModels('t', bad), /not a valid identifier/);
    await assert.rejects(listDataAgents('t', bad), /not a valid identifier/);
  }
  assert.equal(urls.length, 2);
  assert.equal(requireGuid(` ${WS.toUpperCase()} `, 'x'), WS);
});

test('Fabric access problems become clear, bounded messages', async () => {
  const respond = (status, headers = {}) => { globalThis.fetch = async () => new Response('{}', { status, headers }); };
  respond(401);
  await assert.rejects(listWorkspaces('t'), /Sign in again/);
  respond(403);
  await assert.rejects(listSemanticModels('t', WS), /does not have access to semantic models/);
  respond(404);
  await assert.rejects(listDataAgents('t', WS), /was not found or is not visible to you/);
  respond(500);
  await assert.rejects(listWorkspaces('t'), /HTTP 500/);
  globalThis.fetch = async () => new Response(JSON.stringify({ value: 'nope' }));
  await assert.rejects(listWorkspaces('t'), /invalid list/);
});

test('a short throttle is retried once and a long one is reported', async () => {
  let calls = 0;
  globalThis.fetch = async () => ++calls === 1 ? new Response('{}', { status: 429, headers: { 'retry-after': '0' } }) : page([{ id: guid(1), displayName: 'Only' }]);
  assert.equal((await listWorkspaces('t')).items.length, 1);
  assert.equal(calls, 2);
  globalThis.fetch = async () => new Response('{}', { status: 429, headers: { 'retry-after': '120' } });
  await assert.rejects(listWorkspaces('t'), /throttling/);
});

test('the picker functions refuse to call Fabric without a valid sign-in', async () => {
  const { ctx } = testStore();
  let calls = 0;
  globalThis.fetch = async () => { calls++; return page([{ id: guid(1), displayName: 'Visible' }]); };
  await assert.rejects(workspaceChoices(ctx, 'bad'), /Sign in again/);
  await assert.rejects(semanticModelChoices(ctx, WS, userToken({ appid: guid(5) })), /not issued to this app/);
  await assert.rejects(dataAgentChoices(ctx, WS, ''), /Sign in again/);
  assert.equal(calls, 0);
  const token = userToken();
  assert.deepEqual(JSON.parse(await workspaceChoices(ctx, token)), { items: [{ id: guid(1), name: 'Visible' }], truncated: false });
  assert.equal(JSON.parse(await semanticModelChoices(ctx, WS, token)).items.length, 1);
  assert.equal(JSON.parse(await dataAgentChoices(ctx, WS, token)).items.length, 1);
  ctx.Secrets = {};
  await assert.rejects(workspaceChoices(ctx, token), /sign-in is not configured/);
});

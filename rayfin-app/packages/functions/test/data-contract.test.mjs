import assert from 'node:assert/strict';
import test from 'node:test';
import { RayfinContext } from '@microsoft/fabric-user-data-functions';
import { beginGithubSignIn, completeGithubSignIn, githubSignInStatus } from '../dist/auth.js';
import { reviewState } from '../dist/review.js';
import { withCopilot } from '../dist/runtime.js';

const sessionId = '00000000-0000-4000-8000-000000000001';
const runId = '00000000-0000-4000-8000-000000000002';
const record = {
  id: sessionId, status: 'pending', login: '', userCode: 'TEST-CODE',
  verificationUri: 'https://github.com/login/device', message: 'Authorize this code',
  updatedAt: new Date().toISOString(),
};

async function usingTransport(respond, action, claims = { sub: 'test-owner' }) {
  const previous = globalThis.fetch;
  const queries = [];
  globalThis.fetch = async (url, options) => {
    assert.equal(new URL(url).hostname, 'example.invalid');
    const body = JSON.parse(options.body);
    queries.push(body.query);
    const result = respond(body.query);
    if (result instanceof Response) return result;
    return new Response(JSON.stringify({ data: result }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    });
  };
  try {
    const ctx = new RayfinContext({
      rayFinEndpoint: 'https://example.invalid',
      rayfinToken: `header.${Buffer.from(JSON.stringify(claims)).toString('base64url')}.signature`,
      publishableKey: 'pk-test',
    });
    await action(ctx, queries);
  } finally {
    globalThis.fetch = previous;
  }
}

test('sign-in creation serializes the caller and timestamp through the real SDK', async () => {
  await usingTransport(() => ({ createAgentSession: { id: sessionId } }), async (ctx, queries) => {
    assert.match(await beginGithubSignIn(ctx), /^[a-f0-9-]{36}$/);
    assert.equal(queries.length, 1);
    assert.match(queries[0], /owner_id:\s*"test-owner"/);
    assert.match(queries[0], /updatedAt:\s*"\d{4}-\d\d-\d\dT/);
  });
});

test('managed-hosting inserts use the canonical owner expected by the row policy', async () => {
  await usingTransport((query) => {
    if (!/owner_id:\s*"test-owner"/.test(query)) {
      return new Response(JSON.stringify({
        errors: [{ message: 'Could not insert row with given values.' }],
      }), { status: 403, headers: { 'Content-Type': 'application/json' } });
    }
    return { createAgentSession: { id: sessionId } };
  }, async (ctx, queries) => {
    assert.match(await beginGithubSignIn(ctx), /^[a-f0-9-]{36}$/);
    assert.match(queries[0], /owner_id:\s*"test-owner"/);
    assert.ok(!queries[0].includes('/workspaces/'));
  }, {
    idtyp: 'fmi',
    sub: '/tenants/tenant-one/workspaces/workspace-one/appbackends/app-one/users/test-owner',
  });
});

test('session insert failures expose the data-service cause without returning credentials', async () => {
  const token = `header.${Buffer.from(JSON.stringify({ sub: 'test-owner' })).toString('base64url')}.signature`;
  await usingTransport(() => new Response(JSON.stringify({
    errors: [{ message: `Cannot insert NULL into AgentSessions.userCode. Bearer ${token} ghu_fakeCredential` }],
  }), { status: 400, headers: { 'Content-Type': 'application/json' } }),
  async (ctx) => {
    await assert.rejects(() => beginGithubSignIn(ctx), (error) => {
      assert.equal(error.errorCode, 'UserThrown');
      assert.equal(error.properties.stage, 'create-session');
      assert.match(error.message, /Cannot insert NULL into AgentSessions.userCode/);
      assert.ok(!error.message.includes(token));
      assert.ok(!error.message.includes('ghu_fakeCredential'));
      return true;
    });
  });
});

test('sign-in status selects every required field rather than the primary key alone', async () => {
  await usingTransport(() => ({
    agentSessions: { items: [record], hasNextPage: false, endCursor: null },
  }), async (ctx, queries) => {
    const status = JSON.parse(await githubSignInStatus(ctx, sessionId));
    assert.equal(status.status, 'pending');
    assert.equal(status.userCode, 'TEST-CODE');
    assert.equal(status.verificationUri, 'https://github.com/login/device');
    assert.match(queries[0], /\bstatus\b/);
    assert.match(queries[0], /\buserCode\b/);
    assert.doesNotMatch(queries[0], /_by_pk/);
  });
});

test('expired sign-ins are rejected using explicitly selected persisted fields', async () => {
  await usingTransport(() => ({
    agentSessions: {
      items: [{ ...record, status: 'authenticated', updatedAt: '2020-01-01T00:00:00Z' }],
      hasNextPage: false, endCursor: null,
    },
  }), async (ctx, queries) => {
    await assert.rejects(() => withCopilot(ctx, sessionId, async () => {
      assert.fail('Expired sessions must not start a Copilot client');
    }), /expire after eight hours/);
    assert.match(queries[0], /\bupdatedAt\b/);
  });
});

test('a created sign-in advances to starting instead of being rejected as ID-only data', async () => {
  await usingTransport((query) => query.includes('mutation')
    ? { updateAgentSession: null }
    : { agentSessions: { items: [{ ...record, status: 'created' }], hasNextPage: false, endCursor: null } },
  async (ctx, queries) => {
    // Stop at the update response so this contract test never launches the CLI.
    await assert.rejects(() => completeGithubSignIn(ctx, sessionId), /extract result from updateAgentSession/);
    assert.equal(queries.length, 2);
    assert.match(queries[1], /status:\s*"starting"/);
  });
});

test('reusing a started sign-in returns a user-facing error without launching a process', async () => {
  await usingTransport(() => ({
    agentSessions: { items: [{ ...record, status: 'starting' }], hasNextPage: false, endCursor: null },
  }), async (ctx, queries) => {
    await assert.rejects(() => completeGithubSignIn(ctx, sessionId), (error) => {
      assert.equal(error.errorCode, 'UserThrown');
      assert.match(error.message, /already started/);
      return true;
    });
    assert.equal(queries.length, 1);
  });
});

test('review loading retains model settings and name through the real SDK', async () => {
  const run = {
    id: runId, status: 'ready', displayName: 'Test model',
    modelUrl: 'https://app.powerbi.com/groups/00000000-0000-0000-0000-000000000003/modeling/00000000-0000-0000-0000-000000000004',
    dataAgentUrl: '', copilotModel: 'test-model', createdAt: new Date().toISOString(),
  };
  await usingTransport((query) => query.includes('reviewRuns')
    ? { reviewRuns: { items: [run], hasNextPage: false, endCursor: null } }
    : { reviewFindings: { items: [], hasNextPage: false, endCursor: null } },
  async (ctx, queries) => {
    const state = JSON.parse(await reviewState(ctx, runId));
    assert.equal(state.run.modelUrl, run.modelUrl);
    assert.equal(state.run.displayName, 'Test model');
    assert.equal(state.run.copilotModel, 'test-model');
    assert.match(queries[0], /\bmodelUrl\b/);
    assert.doesNotMatch(queries[0], /_by_pk/);
  });
});

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { strToU8, zipSync } from 'fflate';
import { openProfile, ownerId, readArtifact, sealProfile } from '../dist/store.js';
import { packProfile, profileEnvironment, restoreProfile } from '../dist/runtime.js';
import { runReviewItems } from '../dist/review.js';
import { signOutGithub } from '../dist/auth.js';

const key = randomBytes(32).toString('base64');
const context = (owner, extra = {}) => ({
  accessToken: `header.${Buffer.from(JSON.stringify({ ...extra, sub: owner })).toString('base64url')}.signature`,
  Secrets: { PROFILE_ENCRYPTION_KEY: key },
  getDataClient() { throw new Error('No database should be used in this test'); },
});

test('stored GitHub profiles are encrypted and bound to both caller and session', () => {
  const ctx = context('user-one');
  const source = strToU8('sample OAuth profile');
  const encrypted = sealProfile(ctx, 'session-one', source);
  assert.ok(!encrypted.includes('sample OAuth profile'));
  assert.deepEqual(Buffer.from(openProfile(ctx, 'session-one', encrypted)), Buffer.from(source));
  assert.throws(() => openProfile(context('user-two'), 'session-one', encrypted));
  assert.throws(() => openProfile(ctx, 'session-two', encrypted));
  const altered = JSON.parse(encrypted);
  altered.data = Buffer.from('altered').toString('base64');
  assert.throws(() => openProfile(ctx, 'session-one', JSON.stringify(altered)));
});

test('missing caller identity is rejected instead of assigning a shared owner', () => {
  assert.equal(ownerId(context('user-one')), 'user-one');
  assert.throws(() => ownerId({ ...context('unused'), accessToken: 'invalid' }));
  assert.throws(() => ownerId(context('')));
});

test('managed Fabric subjects use the same normalized user ID as Rayfin Auth', () => {
  const subject = '/tenants/tenant-one/workspaces/workspace-one/appbackends/app-one/users/user-one';
  assert.equal(ownerId(context(subject, { idtyp: 'fmi' })), 'user-one');
  assert.equal(ownerId(context(subject)), 'user-one');
  assert.equal(ownerId(context('opaque-user-id')), 'opaque-user-id');
  assert.equal(ownerId(context(`/tenants/${'x'.repeat(250)}/users/user-one`, { idtyp: 'fmi' })), 'user-one');
  assert.throws(() => ownerId(context('/tenants/tenant-one/users/', { idtyp: 'fmi' })));
});

test('encrypted profiles stay bound to the normalized managed identity and session', () => {
  const managed = context('/workspaces/workspace-one/appbackends/app-one/users/user-one', { idtyp: 'fmi' });
  const encrypted = sealProfile(managed, 'session-one', strToU8('sample managed profile'));
  assert.deepEqual(Buffer.from(openProfile(context('user-one'), 'session-one', encrypted)), Buffer.from('sample managed profile'));
  assert.throws(() => openProfile(context('user-two'), 'session-one', encrypted));
  assert.throws(() => openProfile(managed, 'session-two', encrypted));
});

test('sign-in profile archives round trip and reject paths outside their private directory', async () => {
  const source = await mkdtemp(path.join(tmpdir(), 'profile-source-test-'));
  const destination = await mkdtemp(path.join(tmpdir(), 'profile-target-test-'));
  try {
    await writeFile(path.join(source, 'config.json'), '{"example":"not-a-real-credential"}');
    await restoreProfile(destination, await packProfile(source));
    assert.equal(await readFile(path.join(destination, 'config.json'), 'utf8'), '{"example":"not-a-real-credential"}');
    await assert.rejects(() => restoreProfile(destination, zipSync({ '../outside': strToU8('bad') })), /Invalid stored/);
  } finally {
    await rm(source, { recursive: true, force: true });
    await rm(destination, { recursive: true, force: true });
  }
});

test('Copilot child processes do not inherit authoring tokens or app encryption keys', () => {
  const previous = process.env.RAYFIN_TOKEN;
  process.env.RAYFIN_TOKEN = 'fake-authoring-token';
  try {
    const env = profileEnvironment('private-profile');
    for (const name of ['RAYFIN_TOKEN', 'PROFILE_ENCRYPTION_KEY', 'GITHUB_TOKEN', 'GH_TOKEN', 'COPILOT_GITHUB_TOKEN']) {
      assert.equal(env[name], undefined, name);
    }
    assert.equal(env.HOME, 'private-profile');
    assert.equal(env.COPILOT_HOME, 'private-profile');
  } finally {
    if (previous === undefined) delete process.env.RAYFIN_TOKEN; else process.env.RAYFIN_TOKEN = previous;
  }
});

test('hosted invocations reject unbounded and duplicate checklist batches before any data access', async () => {
  for (const ids of [[], ['i01', 'i02', 'i03', 'i04'], ['i01', 'i01']]) {
    await assert.rejects(() => runReviewItems(context('user-one'), 'unused', 'unused', ids), /between one and three distinct/);
  }
});

test('stored artifacts follow continuation cursors and reject incomplete data', async () => {
  let requests = 0;
  const query = {
    where() { return this; }, orderBy() { return this; }, first() { return this; },
    after(cursor) { assert.equal(cursor, 'page-two'); return this; },
    async executePaginated() {
      requests++;
      return requests === 1
        ? { items: [{ part: 0, content: 'first-' }], hasNextPage: true, endCursor: 'page-two' }
        : { items: [{ part: 1, content: 'second' }], hasNextPage: false };
    },
  };
  const ctx = { ...context('user-one'), getDataClient: () => ({ AgentArtifact: { select: () => query } }) };
  assert.equal(await readArtifact(ctx, 'reference', 'snapshot'), 'first-second');
  assert.equal(requests, 2);
  query.executePaginated = async () => ({ items: [{ part: 1, content: 'missing part zero' }], hasNextPage: false });
  await assert.rejects(() => readArtifact(ctx, 'reference', 'snapshot'), /incomplete/);
});

test('sign-out invalidates the session before removing all stored profile chunks', async () => {
  const actions = [];
  const query = {
    where(value) { assert.deepEqual(value, { referenceId: { eq: 'session-one' }, name: { eq: 'github-profile' } }); return this; },
    first() { return this; },
    async execute() { return [{ id: 'chunk-one' }, { id: 'chunk-two' }]; },
  };
  const data = {
    AgentSession: {
      async findById(id) { return { id }; },
      async update(where, fields) { actions.push(['session', where.id, fields.status]); },
    },
    AgentArtifact: {
      select: () => query,
      async delete(where) { actions.push(['delete', where.id]); },
    },
  };
  await signOutGithub({ ...context('user-one'), getDataClient: () => data }, 'session-one');
  assert.deepEqual(actions, [
    ['session', 'session-one', 'signed-out'], ['delete', 'chunk-one'], ['delete', 'chunk-two'],
  ]);
});

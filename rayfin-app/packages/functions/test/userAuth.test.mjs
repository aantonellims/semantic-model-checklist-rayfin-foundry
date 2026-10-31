import { test } from 'node:test';
import assert from 'node:assert/strict';
import { APPROVAL_SCOPES, BASE_SCOPES, DATA_AGENT_SCOPES, authSettings, requiredUserAuth, userAuthConfig, userTokenProvider, validateUserToken } from '../dist/userAuth.js';
import { SIGN_IN_CLIENT, TENANT, USER_OID, userToken } from './helpers/store.mjs';

const config = { clientId: SIGN_IN_CLIENT, tenantId: TENANT };
const reject = (token, pattern) => assert.throws(() => validateUserToken(token, config), pattern);

test('a delegated token issued to the sign-in app for this tenant and the Power BI service is accepted', () => {
  const identity = validateUserToken(userToken(), config);
  assert.equal(identity.oid, USER_OID);
  assert.equal(identity.tenantId, TENANT);
  assert.equal(identity.name, 'Test User');
  assert.deepEqual(identity.scopes, ['Workspace.Read.All', 'SemanticModel.ReadWrite.All', 'Dataset.Read.All']);
  assert.ok(identity.expiresAt > Date.now());
  assert.equal(validateUserToken(userToken({ aud: '00000009-0000-0000-c000-000000000000' }), config).oid, USER_OID);
  assert.equal(validateUserToken(userToken({ aud: 'https://analysis.windows.net/powerbi/api/' }), config).oid, USER_OID);
  assert.equal(validateUserToken(userToken({ appid: undefined, azp: SIGN_IN_CLIENT.toUpperCase() }), config).oid, USER_OID);
  assert.equal(validateUserToken(userToken({ name: undefined, preferred_username: 'a@example.test' }), config).name, 'a@example.test');
  assert.equal(validateUserToken(userToken({ name: undefined }), config).name, USER_OID);
});

test('tokens that are missing, malformed, expired, app-only or issued to someone else are refused', () => {
  for (const bad of [undefined, null, 42, '', 'abc', 'a.b', 'a.b.c.d', `${'a'.repeat(20_000)}.b.c`, 'x'.repeat(80)]) reject(bad, /Sign in again/);
  reject(`aaaa.${Buffer.from('[]').toString('base64url')}.${'s'.repeat(40)}`, /Sign in again/);
  reject(`aaaa.${Buffer.from('not json').toString('base64url')}.${'s'.repeat(40)}`, /Sign in again/);
  reject(userToken({ exp: Math.floor(Date.now() / 1000) - 5 }), /Sign in again/);
  reject(userToken({ exp: Math.floor(Date.now() / 1000) + 10 }), /Sign in again/);
  reject(userToken({ exp: 'soon' }), /Sign in again/);
  reject(userToken({ aud: 'https://graph.microsoft.com' }), /different service/);
  reject(userToken({ aud: undefined }), /different service/);
  reject(userToken({ tid: '55555555-5555-4555-8555-555555555555' }), /different tenant/);
  reject(userToken({ iss: 'https://sts.windows.net/55555555-5555-4555-8555-555555555555/' }), /different tenant/);
  reject(userToken({ appid: '99999999-9999-4999-8999-999999999999' }), /not issued to this app/);
  reject(userToken({ appid: undefined }), /not issued to this app/);
  reject(userToken({ idtyp: 'app' }), /signed-in user is required/);
  reject(userToken({ scp: undefined, roles: ['Dataset.Read.All'] }), /signed-in user is required/);
  reject(userToken({ oid: undefined }), /signed-in user is required/);
  reject(userToken({ oid: 'not-a-guid' }), /signed-in user is required/);
});

test('validation errors never echo token contents', () => {
  const marker = 'PRIVATE-MARKER-VALUE';
  for (const overrides of [{ appid: 'nope', name: marker }, { aud: marker }, { tid: marker }, { exp: 1, name: marker }]) {
    try {
      validateUserToken(userToken(overrides), config);
      assert.fail('expected rejection');
    } catch (error) {
      assert.equal(String(error.message).includes(marker), false);
    }
  }
});

test('sign-in is configured only when the app registration and tenant are valid GUIDs', () => {
  assert.deepEqual(userAuthConfig({ Secrets: { USER_AUTH_CLIENT_ID: ` ${SIGN_IN_CLIENT.toUpperCase()} `, FOUNDRY_TENANT_ID: TENANT } }), config);
  assert.equal(userAuthConfig({ Secrets: {} }), undefined);
  assert.equal(userAuthConfig({ Secrets: { USER_AUTH_CLIENT_ID: 'not-a-guid', FOUNDRY_TENANT_ID: TENANT } }), undefined);
  assert.equal(userAuthConfig({ Secrets: { USER_AUTH_CLIENT_ID: SIGN_IN_CLIENT, FOUNDRY_TENANT_ID: 'test-tenant' } }), undefined);
  const throwing = { Secrets: new Proxy({}, { get() { throw new Error('missing secret'); } }) };
  assert.equal(userAuthConfig(throwing), undefined);
  assert.throws(() => requiredUserAuth(throwing), /sign-in is not configured/);
  assert.equal(authSettings(undefined), null);
});

test('the browser is told the least-privilege scope tiers and the tenant authority, never a secret', () => {
  const settings = authSettings(config);
  assert.equal(settings.authority, `https://login.microsoftonline.com/${TENANT}`);
  assert.equal(settings.clientId, SIGN_IN_CLIENT);
  assert.deepEqual(settings.scopes, BASE_SCOPES);
  assert.deepEqual(settings.dataAgentScopes, DATA_AGENT_SCOPES);
  assert.deepEqual(settings.approvalScopes, APPROVAL_SCOPES);
  for (const scope of [...BASE_SCOPES, ...DATA_AGENT_SCOPES, ...APPROVAL_SCOPES]) assert.match(scope, /^https:\/\/analysis\.windows\.net\/powerbi\/api\/[A-Za-z.]+$/);
  assert.ok(!BASE_SCOPES.some((scope) => /ReadWrite/.test(scope) && !/SemanticModel/.test(scope)), 'broad write scopes are requested only incrementally');
  assert.deepEqual(Object.keys(settings).sort(), ['approvalScopes', 'authority', 'clientId', 'dataAgentScopes', 'scopes', 'tenantId']);
});

test('the token source hands the user token to Fabric only', async () => {
  const provider = userTokenProvider('user-token');
  assert.equal(await provider('https://api.fabric.microsoft.com'), 'user-token');
  await assert.rejects(provider('https://graph.microsoft.com'), /Only Fabric access/);
  await assert.rejects(provider('https://ai.azure.com'), /Only Fabric access/);
});

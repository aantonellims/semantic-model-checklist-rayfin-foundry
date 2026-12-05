// The local end-to-end rig: the real app, on this machine, for as long as the Rayfin host or the Fabric capacity it normally runs on cannot be used.
//   - the real pages, built by rayfin-app/packages/frontend/vite.e2e.config.ts (only the Microsoft sign-in is replaced, by the account of the Azure CLI);
//   - the real functions (rayfin-app/packages/functions/dist/function_app.js), called over the wire protocol of the Fabric User Data Functions host;
//   - the real Microsoft Foundry agents of a deployed environment, and the real Fabric and Power BI services, with the access tokens of the Azure CLI;
//   - an in-memory database (the one of the function tests): nothing is kept when the rig stops.
// Standalone:  node scripts/e2e/rig.mjs [--environment <name>] [--port 3000] [--model-writes enabled]
import fs from 'node:fs';
import http from 'node:http';
import { register } from 'node:module';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { azureToken, isMain, loadState, log, root } from '../lib/cli.mjs';

const functionsDir = path.join(root, 'rayfin-app', 'packages', 'functions');
const POWER_BI = 'https://analysis.windows.net/powerbi/api';
// The app checks that a user token was issued to the sign-in app it declares; for the rig that is the Azure CLI itself.
export const AZURE_CLI_APP = '04b07795-8ddb-461a-bbee-02f9e1bf7b46';
const TOKEN_MINUTES = 8;

/**
 * How long the rig keeps a token of the Azure CLI: eight minutes, and never past two minutes before it expires. The Azure CLI hands out its cached token
 * until a few minutes before its expiry, so a token kept a fixed time from when it was asked for could be sent after it expired: the app then refuses
 * every step with "Sign in again".
 */
export function tokenKeptUntil(token, now) {
  let expires = Infinity;
  try {
    const exp = JSON.parse(Buffer.from(String(token).split('.')[1], 'base64url').toString('utf8')).exp;
    if (Number.isFinite(exp)) expires = exp * 1000 - 120_000;
  } catch { /* not a JWT: kept the usual time */ }
  return Math.min(now + TOKEN_MINUTES * 60_000, expires);
}
const MAX_BODY = 32 * 1024 * 1024;
const MAX_CALLS = 5000;
const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.map': 'application/json',
};

/** The deployments that this machine holds the state of (infra/.deployment/<name>/state.json), by name. */
export function recordedEnvironments(dir = path.join(root, 'infra', '.deployment')) {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(dir, entry.name, 'state.json')))
    .map((entry) => entry.name)
    .sort();
}

/** The deployment whose agents the rig uses when none is named: the only one recorded here, never a guess between several. */
export function defaultEnvironment(dir) {
  const names = recordedEnvironments(dir);
  if (names.length === 1) return names[0];
  throw new Error(names.length
    ? `Several deployments are recorded on this machine (${names.join(', ')}): say whose agents to use with --environment <name>.`
    : 'No deployment is recorded on this machine (infra/.deployment/<environment>/state.json): deploy first (see the README), or point --url at an app that is already running.');
}

/** The names of the parameters of a function the app registered, in order: the last one is the context the host hands to every function. */
export function parameterNames(handler) {
  const match = /^\s*(?:async\s*)?\(([^)]*)\)\s*=>/.exec(Function.prototype.toString.call(handler));
  if (!match) throw new Error('A registered function is not an arrow function: its parameters cannot be read.');
  return match[1].split(',').map((name) => name.trim().replace(/\s*=.*$/, '')).filter(Boolean);
}

/** What a call is logged with: never a token or a seal, and long texts cut. */
export function preview(args) {
  const out = {};
  for (const [key, value] of Object.entries(args ?? {})) {
    if (/token|seal|secret|password|key/i.test(key)) out[key] = '[hidden]';
    else if (typeof value === 'string') out[key] = value.length > 80 ? `${value.slice(0, 80)}… (${value.length} characters)` : value;
    else if (Array.isArray(value)) out[key] = `[${value.length} items]`;
    else out[key] = value;
  }
  return out;
}

/** The answer of the Functions host: the same envelope, and the HTTP status the host gives to a message that is meant for the person (422) or to a failure (500). */
export function envelope(functionName, invocationId, status, output, errors) {
  return JSON.stringify({ functionName, invocationId, status, output, errors });
}

export async function startRig({
  environment = defaultEnvironment(), modelWrites = 'disabled', port = 0, frontendDir = path.join(root, '.e2e', 'frontend'), verbose = false,
} = {}) {
  const state = loadState(environment);
  if (!state.azure?.projectEndpoint || !state.servicePrincipal?.clientSecret) {
    throw new Error(`The environment "${environment}" has no Foundry deployment recorded on this machine (infra/.deployment/${environment}/state.json): the agents cannot be reached.`);
  }
  if (!fs.existsSync(path.join(frontendDir, 'index.html'))) {
    throw new Error(`The pages are not built yet (${path.relative(root, frontendDir)}/index.html is missing). Build them with: npm run -w @rayfin-app/frontend exec -- vite build -c vite.e2e.config.ts`);
  }
  if (!fs.existsSync(path.join(functionsDir, 'dist', 'function_app.js'))) throw new Error('The functions are not built yet. Run: npm run functions:build --prefix rayfin-app');

  register(new URL('./udf-hooks.mjs', import.meta.url));
  const { registry, UserThrownError } = await import('./udf-stub.mjs');
  await import(pathToFileURL(path.join(functionsDir, 'dist', 'function_app.js')).href);
  if (!registry.size) throw new Error('The app registered no function: the rig could not load dist/function_app.js.');
  const { testStore } = await import(pathToFileURL(path.join(functionsDir, 'test', 'helpers', 'store.mjs')).href);

  const store = testStore();
  Object.assign(store.ctx.Secrets, {
    FOUNDRY_PROJECT_ENDPOINT: state.azure.projectEndpoint, FOUNDRY_TENANT_ID: state.servicePrincipal.tenantId,
    FOUNDRY_CLIENT_ID: state.servicePrincipal.clientId, FOUNDRY_CLIENT_SECRET: state.servicePrincipal.clientSecret,
    FOUNDRY_MODEL_DEPLOYMENT: state.azure.modelDeploymentName, USER_AUTH_CLIENT_ID: AZURE_CLI_APP, MODEL_WRITES: modelWrites,
  });

  const tokens = new Map();
  const token = (resource = POWER_BI) => {
    const cached = tokens.get(resource);
    if (cached && cached.until > Date.now()) return cached.value;
    const value = azureToken(resource);
    tokens.set(resource, { value, until: tokenKeptUntil(value, Date.now()) });
    return value;
  };
  const account = () => {
    const claims = JSON.parse(Buffer.from(token().split('.')[1], 'base64url').toString('utf8'));
    const username = claims.upn ?? claims.unique_name ?? claims.preferred_username ?? 'e2e@localhost';
    return { id: claims.oid ?? 'e2e', name: claims.name ?? username, username };
  };

  const calls = [];
  const invoke = async (name, body) => {
    const invocationId = randomUUID();
    const handler = registry.get(name);
    const started = Date.now();
    const record = { n: calls.length + 1, name, at: new Date(started).toISOString(), ms: 0, status: 'Succeeded', args: preview(body), bytes: 0 };
    calls.push(record);
    if (calls.length > MAX_CALLS) calls.shift();
    let answer;
    if (!handler) {
      record.status = 'NotFound';
      answer = { code: 404, body: envelope(name, invocationId, 'Failed', '', [{ errorCode: 'FunctionNotFound', message: `The app has no function named ${name}.`, properties: {} }]) };
    } else {
      try {
        const names = parameterNames(handler);
        const output = await handler(...names.slice(0, -1).map((parameter) => body?.[parameter]), store.ctx);
        record.bytes = typeof output === 'string' ? output.length : 0;
        answer = { code: 200, body: envelope(name, invocationId, 'Succeeded', output, []) };
      } catch (error) {
        const user = error instanceof UserThrownError;
        record.status = user ? 'UserThrown' : 'Failed';
        record.error = String(error instanceof Error ? error.message : error).slice(0, 600);
        answer = {
          code: user ? 422 : 500,
          body: envelope(name, invocationId, user ? 'BadRequest' : 'Failed', '', [{
            errorCode: user ? 'UserThrown' : 'InternalError', message: user ? error.message : 'An internal execution error occured during function execution', properties: {},
          }]),
        };
      }
    }
    record.ms = Date.now() - started;
    if (verbose) log(`  ${record.status.padEnd(10)} ${name} ${record.ms} ms${record.error ? ` — ${record.error.slice(0, 160)}` : ''}`);
    return answer;
  };

  const readBody = (req) => new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) { reject(new Error('The request is too large.')); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
  const send = (res, code, body, type = 'application/json') => {
    res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store' });
    res.end(body);
  };

  let origin = '';
  const server = http.createServer(async (req, res) => {
    try {
      // Only the rig's own page may talk to it: this serves the access token of the person who is signed in to the Azure CLI.
      const host = String(req.headers.host ?? '').toLowerCase();
      if (host !== new URL(origin).host && host !== `localhost:${new URL(origin).port}`) return send(res, 421, '{"error":"misdirected request"}');
      const site = req.headers['sec-fetch-site'];
      if (site && site !== 'same-origin' && site !== 'none') return send(res, 403, '{"error":"cross-site request"}');
      const url = new URL(req.url ?? '/', origin);

      if (url.pathname === '/rayfin.config.json') return send(res, 200, JSON.stringify({ apiUrl: origin, publishableKey: 'pk-e2e-local' }));
      if (url.pathname === '/__e2e/token') return send(res, 200, token(url.searchParams.get('resource') || POWER_BI), 'text/plain');
      if (url.pathname === '/__e2e/whoami') return send(res, 200, JSON.stringify(account()));
      if (url.pathname === '/__e2e/calls') return send(res, 200, JSON.stringify(calls));
      const match = /^\/functions\/([A-Za-z0-9_]+)\/invoke\/?$/.exec(url.pathname);
      if (match && req.method === 'POST') {
        const text = await readBody(req);
        let body;
        try { body = text ? JSON.parse(text) : {}; } catch { return send(res, 400, JSON.stringify({ errors: [{ errorCode: 'InvalidInput', message: 'The input is not valid JSON.' }] })); }
        const answer = await invoke(match[1], body);
        return send(res, answer.code, answer.body);
      }
      if (req.method !== 'GET' && req.method !== 'HEAD') return send(res, 405, '{"error":"method not allowed"}');

      const base = path.resolve(frontendDir);
      let file = path.resolve(base, `.${decodeURIComponent(url.pathname)}`);
      if (file !== base && !file.startsWith(base + path.sep)) return send(res, 403, '{"error":"forbidden"}');
      if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(base, 'index.html');
      return send(res, 200, fs.readFileSync(file), TYPES[path.extname(file)] ?? 'application/octet-stream');
    } catch (error) {
      return send(res, 500, JSON.stringify({ error: String(error instanceof Error ? error.message : error).slice(0, 300) }));
    }
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  origin = `http://127.0.0.1:${server.address().port}`;

  return {
    url: `${origin}/`, origin, environment, calls, store, functions: [...registry.keys()],
    setModelWrites: (value) => { store.ctx.Secrets.MODEL_WRITES = value; },
    token, account,
    close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections?.(); }),
  };
}

if (isMain(import.meta.url)) {
  const arg = (name, fallback) => { const index = process.argv.indexOf(`--${name}`); return index >= 0 ? process.argv[index + 1] : fallback; };
  const rig = await startRig({ environment: arg('environment', undefined), modelWrites: arg('model-writes', 'disabled'), port: Number(arg('port', 0)), verbose: true });
  log(`The end-to-end rig is running at ${rig.url} (${rig.functions.length} functions, model writes ${rig.store.ctx.Secrets.MODEL_WRITES}). Press Ctrl+C to stop it.`);
  process.on('SIGINT', async () => { await rig.close(); process.exit(0); });
}

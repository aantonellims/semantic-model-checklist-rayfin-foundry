import http from 'node:http';
import { Buffer } from 'node:buffer';

export const TOKEN = 'test-token-0123456789abcdef';
export const WORKSPACE_ID = '11111111-1111-4111-8111-111111111111';
export const MODEL_ID = '22222222-2222-4222-8222-222222222222';
export const API_HOST = 'api.fabric.microsoft.com';
export const OPERATION_HOST = 'wabi-west-us3-a-primary-redirect.analysis.windows.net';

export const makePart = (path, text) => ({ path, payload: Buffer.from(text, 'utf8').toString('base64'), payloadType: 'InlineBase64' });
export const makeParts = (files) => Object.entries(files).map(([path, text]) => makePart(path, text));
export const partText = (parts, path) => {
  const found = parts.find((part) => part.path === path);
  return found ? Buffer.from(found.payload, 'base64').toString('utf8') : undefined;
};
export const cloneParts = (parts) => parts.map((part) => ({ ...part }));

/** A clock for tests: `sleep` moves time forward instead of waiting. */
export function createClock(start = 1_700_000_000_000) {
  let time = start;
  return {
    now: () => time,
    sleep: async (ms) => { time += ms; },
    advance: (ms) => { time += ms; },
    get time() { return time; },
  };
}

export const json = (status, body, headers = {}) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { ...(body === undefined ? {} : { 'content-type': 'application/json; charset=utf-8' }), ...headers } });

/**
 * What Fabric does to TMDL text it stores, written independently of the code under test: line endings, trailing blanks, tab indentation,
 * flags, enumeration case, the order of formatString and displayFolder, and blank lines.
 */
export function fabricStyle(text) {
  let out = text.replace(/\r\n?/g, '\n').replace(/[ \t]+$/gm, '');
  out = out.replace(/^((?: {4})+)/gm, (spaces) => '\t'.repeat(spaces.length / 4));
  out = out.replace(/^(\t*)isHidden: true$/gm, '$1isHidden').replace(/^\t*isHidden: false\n/gm, '');
  out = out.replace(/^(\t*summarizeBy: )None$/gm, '$1none');
  out = out.replace(/^(\t+displayFolder: .*\n)(\t+formatString: .*\n)/gm, '$2$1');
  out = out.replace(/\n{3,}/g, '\n\n');
  return `${out.replace(/\n+$/, '')}\n\n`;
}

/** A transform for `config.transform` that rewrites only the parts that changed, the way Fabric stores them. */
export const storeAsFabricDoes = (sent, current) => sent.map((part) => {
  const before = current.find((candidate) => candidate.path === part.path);
  if (before && before.payload === part.payload) return part;
  return part.path.endsWith('.tmdl') ? makePart(part.path, fabricStyle(Buffer.from(part.payload, 'base64').toString('utf8'))) : part;
});

/**
 * A stand-in for the part of the Fabric REST API that the apply core uses. `fetch` can be passed to the code under test.
 * It keeps the definition of one model in memory, answers getDefinition and updateDefinition either at once (200) or as a
 * long-running operation (202 with a Location, polling and, for reads, a /result), and can be told to misbehave.
 */
export function createFakeFabric({
  parts, workspaceId = WORKSPACE_ID, modelId = MODEL_ID, token = TOKEN, readMode = 'lro', writeMode = 'lro', polls = 1,
  locationHost = OPERATION_HOST, events = [],
} = {}) {
  const state = { parts: cloneParts(parts ?? []), previous: null, staleLeft: 0, operations: new Map(), counter: 0 };
  const calls = [];
  const updates = [];
  const injections = [];
  const counts = { getDefinition: 0, updateDefinition: 0, poll: 0, result: 0 };
  const config = {
    readMode, writeMode, polls, locationHost, locationOrigin: '', extraHosts: [], apiHost: API_HOST,
    updateOutcome: 'succeed', applyAt: 'complete', transform: null, staleReadsAfterUpdate: 0,
  };
  const body = (list) => ({ definition: { format: 'TMDL', parts: cloneParts(list) } });
  const origin = () => config.locationOrigin || `https://${config.locationHost}`;

  function inject(kind, responder, { times = 1, skip = 0 } = {}) {
    injections.push({ kind, responder, times, skip, seen: 0 });
  }

  function injected(kind, call) {
    for (const entry of injections) {
      if (entry.kind !== kind) continue;
      entry.seen += 1;
      if (entry.seen > entry.skip && entry.times > 0) {
        entry.times -= 1;
        const response = entry.responder(call);
        if (response) return response;
      }
    }
    return undefined;
  }

  const readable = () => {
    if (state.staleLeft > 0 && state.previous) {
      state.staleLeft -= 1;
      return state.previous;
    }
    return state.parts;
  };

  function applyUpdate(operation) {
    state.previous = cloneParts(state.parts);
    state.parts = config.transform ? config.transform(cloneParts(operation.parts), cloneParts(state.parts)) : cloneParts(operation.parts);
    state.staleLeft = config.staleReadsAfterUpdate;
    operation.applied = true;
  }

  function operationLocation(id) {
    return { location: `${origin()}/v1/operations/${id}`, 'retry-after': '20', 'x-ms-operation-id': id };
  }

  function handleRead(call) {
    counts.getDefinition += 1;
    events.push('getDefinition');
    const hijacked = injected('getDefinition', call);
    if (hijacked) return hijacked;
    if (new URL(call.url).searchParams.get('format') !== 'TMDL') return json(400, { errorCode: 'InvalidRequest', message: 'format must be TMDL' });
    const snapshot = cloneParts(readable());
    if (config.readMode === 'immediate') return json(200, body(snapshot));
    state.counter += 1;
    const id = `00000000-0000-4000-8000-${String(state.counter).padStart(12, '0')}`;
    state.operations.set(id, { kind: 'read', polls: 0, snapshot });
    return json(202, undefined, operationLocation(id));
  }

  function handleUpdate(call) {
    counts.updateDefinition += 1;
    events.push('updateDefinition');
    const hijacked = injected('updateDefinition', call);
    if (hijacked) return hijacked;
    let parsed;
    try { parsed = JSON.parse(call.body); } catch { return json(400, { errorCode: 'InvalidRequest', message: 'The body is not JSON.' }); }
    if (!Array.isArray(parsed?.definition?.parts)) return json(400, { errorCode: 'InvalidRequest', message: 'definition.parts is required.' });
    updates.push({ body: parsed, parts: cloneParts(parsed.definition.parts), call });
    const operation = { kind: 'update', polls: 0, parts: cloneParts(parsed.definition.parts), applied: false, failed: false, finished: false };
    if (config.applyAt === 'submit') applyUpdate(operation);
    if (config.writeMode === 'immediate') {
      if (!operation.applied) applyUpdate(operation);
      return json(200, undefined);
    }
    state.counter += 1;
    const id = `00000000-0000-4000-8000-${String(state.counter).padStart(12, '0')}`;
    state.operations.set(id, operation);
    return json(202, undefined, operationLocation(id));
  }

  function finishUpdate(operation) {
    operation.finished = true;
    if (config.updateOutcome === 'succeed') { if (!operation.applied) applyUpdate(operation); return; }
    operation.failed = true;
    if (config.updateOutcome === 'fail-after-apply' && !operation.applied) applyUpdate(operation);
  }

  function handlePoll(id, call) {
    counts.poll += 1;
    events.push('poll');
    const hijacked = injected('poll', call);
    if (hijacked) return hijacked;
    const operation = state.operations.get(id);
    if (!operation) return json(404, { errorCode: 'OperationNotFound', message: 'No such operation.' });
    operation.polls += 1;
    if (operation.polls <= config.polls) return json(200, { status: 'Running', createdTimeUtc: '2026-11-11T10:00:00Z', percentComplete: null });
    if (operation.kind === 'read') {
      return config.readMode === 'lro-inline'
        ? json(200, { status: 'Succeeded', ...body(operation.snapshot) })
        : json(200, { status: 'Succeeded', percentComplete: 100, error: null });
    }
    if (!operation.finished) finishUpdate(operation);
    return operation.failed
      ? json(200, { status: 'Failed', error: { errorCode: 'Workload_FailedToParseFile', message: `Dataset Workload failed to import the dataset. Line - '\t\tbogusProperty: 42' (token ${token})`, isRetriable: false } })
      : json(200, { status: 'Succeeded', percentComplete: 100, error: null });
  }

  function handleResult(id, call) {
    counts.result += 1;
    events.push('result');
    const hijacked = injected('result', call);
    if (hijacked) return hijacked;
    const operation = state.operations.get(id);
    if (!operation) return json(404, { errorCode: 'OperationNotFound', message: 'No such operation.' });
    if (operation.kind === 'read') return json(200, body(operation.snapshot));
    return json(400, { requestId: 'r', errorCode: 'OperationHasNoResult', message: 'The operation has no result.', isRetriable: false }, { 'x-ms-public-api-error-code': 'OperationHasNoResult' });
  }

  async function fetchFake(url, init = {}) {
    const target = new URL(url);
    const headers = new Headers(init.headers ?? {});
    const call = {
      index: calls.length, method: (init.method ?? 'GET').toUpperCase(), url: String(url), host: target.host, pathname: target.pathname, search: target.search,
      authorization: headers.get('authorization'), contentType: headers.get('content-type'), redirect: init.redirect, body: init.body, signal: init.signal,
    };
    calls.push(call);
    if (init.signal?.aborted) throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
    if (![config.apiHost, config.locationHost, ...config.extraHosts].includes(target.host)) throw new TypeError('fetch failed');
    if (call.authorization !== `Bearer ${token}`) return json(401, { errorCode: 'Unauthorized', message: 'The token is not valid.' });
    const read = /^\/v1\/workspaces\/([^/]+)\/semanticModels\/([^/]+)\/getDefinition$/.exec(target.pathname);
    const write = /^\/v1\/workspaces\/([^/]+)\/semanticModels\/([^/]+)\/updateDefinition$/.exec(target.pathname);
    const operation = /^\/v1\/operations\/([^/]+)(\/result)?$/.exec(target.pathname);
    if (read || write) {
      const [, ws, model] = read ?? write;
      if (ws !== workspaceId || model !== modelId) return json(404, { errorCode: 'ItemNotFound', message: 'The item was not found.' });
      if (call.method !== 'POST') return json(405, { errorCode: 'MethodNotAllowed', message: 'Use POST.' });
      return read ? handleRead(call) : handleUpdate(call);
    }
    if (operation && call.method === 'GET') return operation[2] ? handleResult(operation[1], call) : handlePoll(operation[1], call);
    return json(404, { errorCode: 'NotFound', message: 'Nothing here.' });
  }

  return {
    fetch: fetchFake,
    config,
    calls,
    updates,
    counts,
    events,
    inject,
    get parts() { return cloneParts(state.parts); },
    setParts(next) { state.parts = cloneParts(next); },
    /** Changes the model the way another person would, outside the code under test. */
    mutate(change) { state.parts = cloneParts(change(cloneParts(state.parts))); },
    callsTo: (host) => calls.filter((call) => call.host === host),
  };
}

/** Serves a fake over HTTP on the loopback address, for tests that run a program in another process. */
export async function startFakeFabricServer(fake) {
  const server = http.createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    const origin = `http://127.0.0.1:${server.address().port}`;
    const answer = await fake.fetch(`${origin}${request.url}`, { method: request.method, headers: request.headers, body: chunks.length ? Buffer.concat(chunks).toString('utf8') : undefined });
    response.writeHead(answer.status, Object.fromEntries(answer.headers));
    response.end(Buffer.from(await answer.arrayBuffer()));
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;
  fake.config.apiHost = `127.0.0.1:${port}`;
  fake.config.locationHost = `127.0.0.1:${port}`;
  fake.config.locationOrigin = origin;
  return { origin, baseUrl: `${origin}/v1`, close: () => new Promise((resolve) => server.close(resolve)) };
}

import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { CAPACITY_LIMIT_TEXT, isCapacityLimit } from './capacity.js';

const FABRIC_API = 'https://api.fabric.microsoft.com/v1';
const PBI_API = 'https://api.powerbi.com/v1.0/myorg';
const GUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';

// Extracts workspace and semantic model ids from a Power BI / Fabric portal URL.
export function parseModelUrl(url) {
  let u;
  try {
    u = new URL(String(url).trim());
  } catch {
    throw new Error('Invalid URL.');
  }
  if (u.protocol !== 'https:' || !/(^|\.)(powerbi\.com|fabric\.microsoft\.com)$/i.test(u.hostname)) {
    throw new Error('URL must be a Power BI or Fabric portal URL.');
  }
  const m = new RegExp(`/groups/(${GUID})/(?:datasets|semanticmodels|modeling|models)/(${GUID})(?:/|$)`, 'i').exec(u.pathname);
  if (!m) {
    throw new Error('Could not find /groups/<workspaceId>/(datasets|semanticmodels|modeling)/<modelId> in the URL.');
  }
  return { workspaceId: m[1], modelId: m[2] };
}

// Local-dev token provider based on the Azure CLI. Swap for another provider when hosted.
export function azCliTokenProvider() {
  const cache = new Map();
  const fetchToken = (resource) =>
    new Promise((resolve, reject) => {
      execFile(
        process.platform === 'win32' ? 'cmd.exe' : 'az',
        [...(process.platform === 'win32' ? ['/c', 'az'] : []), 'account', 'get-access-token', '--resource', resource, '--query', 'accessToken', '-o', 'tsv'],
        { timeout: 60000 },
        (err, stdout, stderr) => (err ? reject(new Error(`az login required: ${(stderr || err.message).trim()}`)) : resolve(stdout.trim())),
      );
    });
  return async (resource) => {
    const hit = cache.get(resource);
    if (hit && hit.exp > Date.now()) return hit.token;
    let token;
    try {
      token = await fetchToken(resource);
    } catch {
      await new Promise((r) => setTimeout(r, 2000));
      token = await fetchToken(resource);
    }
    cache.set(resource, { token, exp: Date.now() + 30 * 60 * 1000 });
    return token;
  };
}

async function http(url, token, init = {}) {
  const res = await fetch(url, {
    ...init,
    signal: init.signal ?? AbortSignal.timeout(45_000),
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(init.headers || {}) },
  });
  return res;
}

// Extracts workspace and item ids from a Fabric Data Agent URL (e.g. .../groups/<ws>/aiskills/<id> or /dataagents/<id>).
export function parseDataAgentUrl(url) {
  let u;
  try {
    u = new URL(String(url).trim());
  } catch {
    throw new Error('Invalid Data Agent URL.');
  }
  if (u.protocol !== 'https:' || !/(^|\.)(fabric\.microsoft\.com|powerbi\.com)$/i.test(u.hostname)) throw new Error('Data Agent URL must be a Fabric portal URL.');
  const m = new RegExp(`/groups/(${GUID})/(?:aiskills|dataagents)/(${GUID})(?:/|$)`, 'i').exec(u.pathname);
  if (!m) throw new Error('Could not find /groups/<workspaceId>/<type>/<dataAgentId> in the Data Agent URL.');
  return { workspaceId: m[1], itemId: m[2], url: u.toString() };
}

// An answer that is an error. A capacity that is over its limits says so in the body, whatever the status, and then the permissions of the user are not the
// problem: it is told as that (the words of the app, which say what to do), and any other answer keeps the message it was given.
async function refusedOr(res, message) {
  const body = await res.text().catch(() => '');
  return new Error(isCapacityLimit(body.slice(0, 4000)) ? CAPACITY_LIMIT_TEXT : message);
}

// Downloads any Fabric item definition (long-running operation) and returns decoded text parts.
export async function fetchItemDefinition({ workspaceId, itemId, getToken, signal = AbortSignal.timeout(180_000) }) {
  const token = await getToken('https://api.fabric.microsoft.com');
  let res = await http(`${FABRIC_API}/workspaces/${workspaceId}/items/${itemId}/getDefinition`, token, { method: 'POST', signal });
  if (res.status === 202) {
    const location = res.headers.get('location');
    for (let i = 0; i < 60; i++) {
      await delay(Math.max(1, Number(res.headers.get('retry-after') || 2)) * 1000, undefined, { signal });
      res = await http(location, token, { signal });
      if (res.status === 200) {
        const state = await res.clone().json().catch(() => ({}));
        if (state.definition) break;
        if (state.status === 'Succeeded') {
          res = await http(`${location}/result`, token, { signal });
          break;
        }
        if (state.status === 'Failed') throw new Error(`getDefinition failed: ${JSON.stringify(state.error)}`);
      }
      if (res.status >= 400) throw await refusedOr(res, `getDefinition poll failed (${res.status})`);
    }
  }
  if (!res.ok) throw await refusedOr(res, `Data Agent definition not readable (${res.status}). The signed-in user needs Read+Write on the Data Agent.`);
  const body = await res.json();
  const parts = (body.definition?.parts ?? []).filter((p) => p.payloadType === 'InlineBase64');
  if (!parts.length) throw new Error('The Data Agent definition is empty.');
  return new Map(parts.map((p) => [p.path, Buffer.from(p.payload, 'base64').toString('utf8')]));
}

export class SemanticModelClient {
  /** @param {{ workspaceId: string, modelId: string, getToken?: (resource: string) => Promise<string>, signal?: AbortSignal }} options */
  constructor({ workspaceId, modelId, getToken = azCliTokenProvider(), signal = undefined }) {
    this.workspaceId = workspaceId;
    this.modelId = modelId;
    this.getToken = getToken;
    this.signal = signal;
    this.files = null;
    this.info = null;
  }

  async getWorkspaceName() {
    try {
      const token = await this.getToken('https://api.fabric.microsoft.com');
      const res = await http(`${FABRIC_API}/workspaces/${this.workspaceId}`, token, { signal: this.signal });
      if (!res.ok) return this.workspaceId;
      const workspace = await res.json();
      // The same answer says whether the workspace is on a Fabric capacity: Copilot and Data Agents need one.
      this.capacityId = typeof workspace.capacityId === 'string' ? workspace.capacityId : '';
      return workspace.displayName;
    } catch {
      return this.workspaceId;
    }
  }

  async getInfo() {
    if (this.info) return this.info;
    const token = await this.getToken('https://api.fabric.microsoft.com');
    const res = await http(`${FABRIC_API}/workspaces/${this.workspaceId}/semanticModels/${this.modelId}`, token, { signal: this.signal });
    if (!res.ok) {
      const hint = res.status === 404 || res.status === 403 ? ' The Fabric connection cannot see this workspace/model. Check the tenant and model permissions; hosted reviews use the Fabric app owner identity.' : '';
      throw new Error(`Fabric get semantic model failed (${res.status}).${hint}`);
    }
    this.info = await res.json();
    return this.info;
  }

  // Downloads the model definition in TMDL format (long-running operation) and caches the decoded files.
  async loadDefinition() {
    if (this.files) return this.files;
    const token = await this.getToken('https://api.fabric.microsoft.com');
    const signal = this.signal ?? AbortSignal.timeout(180_000);
    const start = `${FABRIC_API}/workspaces/${this.workspaceId}/semanticModels/${this.modelId}/getDefinition?format=TMDL`;
    let res = await http(start, token, { method: 'POST', signal });
    if (res.status === 202) {
      const location = res.headers.get('location');
      for (let i = 0; i < 90; i++) {
        await delay(Math.max(1, Number(res.headers.get('retry-after') || 2)) * 1000, undefined, { signal });
        res = await http(location, token, { signal });
        if (res.status === 200) {
          const state = await res.clone().json().catch(() => ({}));
          if (state.status === 'Succeeded' || state.definition) {
            if (!state.definition) res = await http(`${location}/result`, token, { signal });
            break;
          }
          if (state.status === 'Failed') throw new Error(`getDefinition failed: ${JSON.stringify(state.error)}`);
        }
        if (res.status >= 400) throw new Error(`getDefinition poll failed (${res.status}): ${await res.text()}`);
      }
    }
    if (!res.ok) {
      const body = await res.text();
      const hint = res.status === 404 || res.status === 403 ? ' Reading the definition requires Read+Write permission on the semantic model (and the model must not be a system-generated usage metrics model).' : '';
      throw new Error(`getDefinition failed (${res.status}).${hint} ${body.slice(0, 300)}`);
    }
    const body = await res.json();
    const parts = body.definition?.parts;
    if (!parts) throw new Error('getDefinition returned no definition parts.');
    this.files = new Map(
      parts.filter((p) => p.payloadType === 'InlineBase64').map((p) => [p.path, Buffer.from(p.payload, 'base64').toString('utf8')]),
    );
    return this.files;
  }

  async executeDax(query, maxRows = 200) {
    const token = await this.getToken('https://analysis.windows.net/powerbi/api');
    const res = await http(`${PBI_API}/groups/${this.workspaceId}/datasets/${this.modelId}/executeQueries`, token, {
      method: 'POST',
      body: JSON.stringify({ queries: [{ query }], serializerSettings: { includeNulls: true } }),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`executeQueries failed (${res.status}): ${text.slice(0, 1500)}`);
    const json = JSON.parse(text);
    const first = json.results?.[0];
    if (first?.error) throw new Error(JSON.stringify(first.error).slice(0, 1500));
    const rows = first?.tables?.[0]?.rows ?? [];
    return { rowCount: rows.length, rows: rows.slice(0, maxRows) };
  }
}

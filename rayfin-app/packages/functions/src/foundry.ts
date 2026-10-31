import type { StoreContext } from './store.js';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { withinDeadline } from './deadline.js';
import { publicError } from './errors.js';

/** The Foundry prompt agents created by infra/agents (see scripts/deploy-foundry.mjs). */
export const AGENT_NAMES = {
  model: 'smc-model-reviewer',
  dax: 'smc-dax-reviewer',
  prepai: 'smc-prepai-reviewer',
  summary: 'smc-summarizer',
  fix: 'smc-fix-author',
} as const;
export type AgentKey = keyof typeof AGENT_NAMES;

export type ToolHandler = (args: Record<string, unknown>, signal: AbortSignal) => Promise<string>;

export interface FoundryClient {
  readonly endpoint: string;
  getToken(): Promise<string>;
}

export interface RunResult {
  text: string;
  rounds: number;
  toolCalls: string[];
}

const ENDPOINT_PATTERN = /^https:\/\/([a-z0-9-]+)\.services\.ai\.azure\.com\/api\/projects\/([A-Za-z0-9_-]+)$/;
const tokenCache = new Map<string, { token: string; expires: number }>();
const tokenRequests = new Map<string, Promise<string>>();

/** Rejects anything that is not a Foundry project endpoint so the app can never be pointed at another host. */
export function validateProjectEndpoint(raw: string): string {
  const endpoint = raw.trim().replace(/\/+$/, '');
  if (!ENDPOINT_PATTERN.test(endpoint)) {
    throw new Error('The Foundry project endpoint is not configured correctly. Expected https://<account>.services.ai.azure.com/api/projects/<project>.');
  }
  return endpoint;
}

export function requiredSecret(ctx: Pick<StoreContext, 'Secrets'>, name: keyof StoreContext['Secrets']): string {
  try {
    const value = ctx.Secrets[name];
    if (typeof value === 'string' && value.trim()) return value.trim();
  } catch {
    // Missing deployed secrets throw when read from the SDK's secret proxy.
  }
  throw new Error(`The required ${name} secret is missing. Run the deployment script to configure the app.`);
}

async function servicePrincipalToken(tenantId: string, clientId: string, clientSecret: string): Promise<string> {
  const key = createHash('sha256').update(`${tenantId}:${clientId}:${clientSecret}`).digest('hex');
  const cached = tokenCache.get(key);
  if (cached && cached.expires - Date.now() > 120_000) return cached.token;
  const pending = tokenRequests.get(key);
  if (pending) return pending;
  const request = acquireToken(tenantId, clientId, clientSecret).then(({ token, expires }) => {
    tokenCache.set(key, { token, expires });
    return token;
  }).finally(() => tokenRequests.delete(key));
  tokenRequests.set(key, request);
  return request;
}

async function acquireToken(tenantId: string, clientId: string, clientSecret: string) {
  const response = await fetch(`https://login.microsoftonline.com/${encodeURIComponent(tenantId)}/oauth2/v2.0/token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret, scope: 'https://ai.azure.com/.default',
    }),
    signal: AbortSignal.timeout(20_000),
  });
  const body: unknown = await response.json().catch(() => ({}));
  const record = body && typeof body === 'object' ? body as Record<string, unknown> : {};
  if (!response.ok || typeof record.access_token !== 'string') {
    throw new Error('The app could not sign in to Microsoft Foundry. Check the deployed Foundry service principal and its secret.');
  }
  const expiresIn = typeof record.expires_in === 'number' ? record.expires_in : 3000;
  return { token: record.access_token, expires: Date.now() + expiresIn * 1000 };
}

/**
 * Builds the Foundry client for one invocation. Preferred identity: the dedicated service principal
 * created by the deployment script (secrets FOUNDRY_TENANT_ID/CLIENT_ID/CLIENT_SECRET).
 */
export function foundryClient(ctx: Pick<StoreContext, 'Secrets'>): FoundryClient {
  const endpoint = validateProjectEndpoint(requiredSecret(ctx, 'FOUNDRY_PROJECT_ENDPOINT'));
  const tenantId = requiredSecret(ctx, 'FOUNDRY_TENANT_ID');
  const clientId = requiredSecret(ctx, 'FOUNDRY_CLIENT_ID');
  const clientSecret = requiredSecret(ctx, 'FOUNDRY_CLIENT_SECRET');
  return { endpoint, getToken: () => servicePrincipalToken(tenantId, clientId, clientSecret) };
}

function messageFrom(body: unknown, status: number): string {
  if (body && typeof body === 'object' && 'error' in body) {
    const error = (body as { error?: unknown }).error;
    if (error && typeof error === 'object' && 'message' in error && typeof (error as { message: unknown }).message === 'string') {
      return (error as { message: string }).message.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]').slice(0, 600);
    }
  }
  return `HTTP ${status}`;
}

async function post(client: FoundryClient, path: string, payload: unknown, deadline: number, signal: AbortSignal): Promise<Record<string, unknown>> {
  const token = await client.getToken();
  for (let attempt = 0; ; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('The agent did not finish within the time available for one step. Completed results are saved; run the check again.');
    const response = await fetch(`${client.endpoint}${path}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    });
    const text = await response.text();
    let body: unknown;
    try { body = JSON.parse(text); } catch { body = undefined; }
    if (response.ok) {
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Foundry returned an invalid response.');
      return body as Record<string, unknown>;
    }
    const transient = response.status === 429 || response.status >= 500;
    if (transient && attempt < 3) {
      const retryAfter = response.headers.get('retry-after');
      const wait = retryAfter
        ? Math.max(0, Number.isFinite(Number(retryAfter)) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now())
        : 1500 * 2 ** attempt;
      if (!Number.isFinite(wait) || wait + 3000 >= deadline - Date.now()) {
        throw new Error(`Foundry is temporarily unavailable (HTTP ${response.status}). Retry the unfinished check after the service recovers.`);
      }
      await sleep(wait, undefined, { signal });
      continue;
    }
    throw new Error(`Foundry agent call failed: ${messageFrom(body, response.status)}`);
  }
}

async function get(client: FoundryClient, path: string): Promise<Record<string, unknown>> {
  const response = await fetch(`${client.endpoint}${path}`, {
    headers: { Authorization: `Bearer ${await client.getToken()}` },
    signal: AbortSignal.timeout(20_000),
  });
  const body: unknown = await response.json().catch(() => undefined);
  if (!response.ok || !body || typeof body !== 'object') throw new Error(`Foundry request failed: ${messageFrom(body, response.status)}`);
  return body as Record<string, unknown>;
}

/** Names of the checklist agents that exist in the Foundry project (for the health banner). */
export async function existingAgents(client: FoundryClient): Promise<string[]> {
  const body = await get(client, '/agents?api-version=v1&limit=100');
  if (!Array.isArray(body.data)) throw new Error('Foundry returned an invalid agent list.');
  const data = body.data as { name?: unknown }[];
  const wanted = new Set<string>(Object.values(AGENT_NAMES));
  return data.map((agent) => agent.name).filter((name): name is string => typeof name === 'string' && wanted.has(name));
}

interface OutputItem { type?: string; name?: string; arguments?: string; call_id?: string; content?: { type?: string; text?: string }[] }

function outputText(items: OutputItem[]): string {
  return items.filter((item) => item.type === 'message')
    .flatMap((item) => item.content ?? []).filter((part) => part.type === 'output_text' && typeof part.text === 'string')
    .map((part) => part.text as string).join('\n').trim();
}

/**
 * Runs one Foundry prompt agent to completion: sends the input, executes every function call the
 * agent requests with the supplied handlers, returns their output and repeats until the agent answers.
 */
export async function runAgent(client: FoundryClient, options: {
  agent: string;
  input: string;
  tools?: Record<string, ToolHandler>;
  timeoutMs: number;
  maxRounds?: number;
  /** Checked after each round of tool calls; return true to finish without another model round trip. */
  stopWhen?: () => boolean;
}): Promise<RunResult> {
  return await withinDeadline(options.timeoutMs, async (signal) => {
    const deadline = Date.now() + options.timeoutMs;
    const handlers = options.tools ?? {};
    const toolCalls: string[] = [];
    let previous: string | undefined;
    let input: unknown = options.input;
    const maxRounds = options.maxRounds ?? 60;
    for (let round = 1; round <= maxRounds; round++) {
      const roundStarted = Date.now();
      const response = await post(client, '/openai/v1/responses', {
        input, store: true, agent_reference: { type: 'agent_reference', name: options.agent },
        ...(previous ? { previous_response_id: previous } : {}),
      }, deadline, signal);
      if (process.env.SMC_TRACE) {
        const names = (Array.isArray(response.output) ? response.output as OutputItem[] : []).filter((i) => i.type === 'function_call').map((i) => i.name);
        const usage = response.usage as { input_tokens?: number; output_tokens?: number } | undefined;
        console.log(`  round ${round}: ${((Date.now() - roundStarted) / 1000).toFixed(1)}s in=${usage?.input_tokens ?? '?'} out=${usage?.output_tokens ?? '?'} ${names.join(',')}`);
      }
      if (response.status !== 'completed') {
        throw new Error(`The Foundry agent run ${String(response.status)}: ${messageFrom({ error: response.error }, 0)}`);
      }
      previous = typeof response.id === 'string' ? response.id : undefined;
      if (!Array.isArray(response.output)) throw new Error('Foundry returned no agent output.');
      const items = response.output as OutputItem[];
      const calls = items.filter((item) => item.type === 'function_call' && item.call_id && item.name);
      if (!calls.length) return { text: outputText(items), rounds: round, toolCalls };
      if (!previous) throw new Error('Foundry did not return a response id to continue the tool conversation.');
      input = await Promise.all(calls.map(async (call) => {
        const name = String(call.name);
        toolCalls.push(name);
        let output: string;
        try {
          signal.throwIfAborted();
          const args: unknown = JSON.parse(call.arguments || '{}');
          if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Tool arguments must be a JSON object.');
          const handler = handlers[name];
          output = handler
            ? await handler(args as Record<string, unknown>, signal)
            : `Unknown tool "${name}".`;
        } catch (error) {
          signal.throwIfAborted();
          console.error(`Foundry tool failed: ${name}`);
          output = `Tool error: ${publicError(error)}`;
        }
        return { type: 'function_call_output', call_id: call.call_id, output: output.slice(0, 60_000) };
      }));
      if (options.stopWhen?.()) return { text: 'DONE', rounds: round, toolCalls };
    }
    throw new Error('The agent used too many tool rounds without finishing. Run the check again.');
  });
}

import type { StoreContext } from './store.js';
import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { withinDeadline } from './deadline.js';
import { publicError } from './errors.js';
import { LEARN_GROUNDING_POLICY } from './resources.generated.js';
import { addUsage, noUsage, usageOf, type TokenUsage } from './usage.js';

/** Native Copilot-harness agents deployed from infra/foundry-native. */
export const AGENT_NAMES = {
  model: 'smc-native-model-reviewer',
  dax: 'smc-native-dax-reviewer',
  prepai: 'smc-native-prepai-reviewer',
  summary: 'smc-native-summarizer',
  fix: 'smc-native-fix-author',
  improve: 'smc-native-improver',
  questions: 'smc-native-question-writer',
  evaluate: 'smc-native-evaluator',
} as const;
export type AgentKey = keyof typeof AGENT_NAMES;

export type ToolHandler = (args: Record<string, unknown>, signal: AbortSignal) => Promise<string>;

export interface FoundryClient {
  readonly endpoint: string;
  readonly runtime?: 'copilot';
  getToken(): Promise<string>;
}

export interface RunResult {
  text: string;
  rounds: number;
  toolCalls: string[];
  conversationId?: string;
  /** The conversation ended on an answer of the agent that is owed nothing, so a later step can go on in it. False when it was left with tool results unanswered, or a closing round failed. */
  reusable?: boolean;
  /** What the model deployment counted for the completed responses of the run; absent when Foundry reported none. */
  usage?: TokenUsage;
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
  return { endpoint, runtime: 'copilot', getToken: () => servicePrincipalToken(tenantId, clientId, clientSecret) };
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

/** A healthy request is answered in about a second. One that has not been answered after this long is given up on and asked again. */
const REQUEST_MS = 30_000;
/** A request that took longer than this to be accepted is reported in the step trace, so that a service that is slow to take work shows up there. */
const SLOW_REQUEST_MS = 10_000;
/** The longest a step waits when the service asks it to come back later; a longer wait is reported at once rather than spent. */
const MAX_RETRY_WAIT_MS = 45_000;
/** A fresh conversation after a silent service needs time to do the whole check again; with less left the step ends and the check is run again from the start. */
const MIN_RESTART_AFTER_SILENCE_MS = 100_000;

/** Tuning and reporting for the requests that start a conversation or a round. */
interface RequestOptions {
  requestMs?: number;
  slowMs?: number;
  /** Told when a request is slow, repeated or refused, for the step trace. */
  notify?: (event: string) => void;
}

/** A request the service did not answer in time, even when it was repeated: this conversation cannot be relied on. */
class RequestTimedOutError extends Error {}

async function post(client: FoundryClient, path: string, payload: unknown, deadline: number, signal: AbortSignal, options: RequestOptions = {}): Promise<Record<string, unknown>> {
  const token = await client.getToken();
  const requestMs = options.requestMs ?? REQUEST_MS;
  const began = Date.now();
  for (let attempt = 0; ; attempt++) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error('The agent did not finish within the time available for one step. Completed results are saved; run the check again.');
    if (process.env.SMC_TRACE) console.log(`  Foundry POST ${path} attempt ${attempt + 1}`);
    // A request has a limit of its own: the step's deadline alone let one that was never answered use up the whole step.
    const attemptLimit = AbortSignal.timeout(requestMs);
    let response: Response;
    let text: string;
    try {
      response = await fetch(`${client.endpoint}${path}`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...(client.runtime === 'copilot' ? { 'Foundry-Features': 'MicrosoftCopilot=V1Preview' } : {}) },
        body: JSON.stringify(payload),
        signal: AbortSignal.any([signal, attemptLimit]),
      });
      text = await response.text();
    } catch (error) {
      signal.throwIfAborted();
      // Only a request that ran into its own limit is asked again; any other failure is reported as it is.
      if (!attemptLimit.aborted) throw error;
      const limit = requestMs < 1000 ? `${requestMs} ms` : `${Math.round(requestMs / 1000)} s`;
      if (attempt >= 1) throw new RequestTimedOutError(`Foundry did not answer the request within ${limit}, even when it was repeated. Completed results are saved; run the check again.`);
      options.notify?.(`no answer within ${limit}, asking again`);
      continue;
    }
    if (process.env.SMC_TRACE) console.log(`  Foundry HTTP ${response.status} ${path}`);
    let body: unknown;
    try { body = JSON.parse(text); } catch { body = undefined; }
    if (response.ok) {
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('Foundry returned an invalid response.');
      const took = Date.now() - began;
      if (took >= (options.slowMs ?? SLOW_REQUEST_MS)) options.notify?.(`Foundry took ${Math.round(took / 1000)}s to accept the request`);
      return body as Record<string, unknown>;
    }
    const transient = response.status === 429 || response.status >= 500;
    if (transient && attempt < 3) {
      const retryAfter = response.headers.get('retry-after');
      const wait = retryAfter
        ? Math.max(0, Number.isFinite(Number(retryAfter)) ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now())
        : 1500 * 2 ** attempt;
      if (!Number.isFinite(wait) || wait > MAX_RETRY_WAIT_MS || wait + 3000 >= deadline - Date.now()) {
        throw new Error(`Foundry is temporarily unavailable (HTTP ${response.status}${Number.isFinite(wait) ? `, asked to wait ${Math.round(wait / 1000)} s` : ''}). Retry the unfinished check after the service recovers.`);
      }
      options.notify?.(`Foundry answered HTTP ${response.status}, trying again in ${Math.round(wait / 1000)}s`);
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
  const found = data.map((agent) => agent.name).filter((name): name is string => typeof name === 'string' && wanted.has(name));
  if (client.runtime === 'copilot') {
    await Promise.all(found.map(async (name) => {
      const agent = await get(client, `/agents/${encodeURIComponent(name)}?api-version=v1`);
      const versions = agent.versions as { latest?: { definition?: { harness?: { type?: string }; skills?: unknown[] } } } | undefined;
      const definition = versions?.latest?.definition;
      if (definition?.harness?.type !== 'microsoft_copilot_preview' || !Array.isArray(definition.skills) || !definition.skills.length
        || !definition.skills.every((skill) => skill && typeof skill === 'object' && 'name' in skill && typeof skill.name === 'string'
          && 'version' in skill && /^[1-9]\d*$/.test(String(skill.version)))) {
        throw new Error(`Agent ${name} is missing the Microsoft Copilot harness or native Skill references. Redeploy the native configuration.`);
      }
    }));
  }
  return found;
}

interface OutputItem { id?: string; type?: string; name?: string; server_label?: string; arguments?: string; call_id?: string; content?: { type?: string; text?: string }[] }

function mcpToolName(item: Pick<OutputItem, 'name' | 'server_label'>, label: string): string | undefined {
  if (item.server_label === label) return item.name;
  const prefix = `${label}___`;
  return item.server_label === 'managed_tools' && item.name?.startsWith(prefix) ? item.name.slice(prefix.length) : undefined;
}

function approvedLearnRequest(name: string | undefined, args: unknown): boolean {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return false;
  if (name === 'microsoft_docs_search' && 'query' in args && typeof args.query === 'string'
    && args.query.length <= 256 && Object.keys(args).every((key) => key === 'query')) {
    const normalize = (value: string) => value.trim().replace(/\s+/g, ' ').toLowerCase();
    const query = args.query;
    return LEARN_GROUNDING_POLICY.queries.some((allowed) => normalize(allowed) === normalize(query));
  }
  if (name === 'microsoft_docs_fetch' && 'url' in args && typeof args.url === 'string'
    && Object.keys(args).every((key) => key === 'url')) {
    return LEARN_GROUNDING_POLICY.sourcePaths.some((path) =>
      args.url === `https://learn.microsoft.com${path}` || args.url === `https://learn.microsoft.com/en-us${path}`);
  }
  return false;
}

export function nativeMcpApproval(item: Pick<OutputItem, 'name' | 'server_label' | 'arguments'>): { approve: boolean; reason: string } {
  try {
    const args: unknown = JSON.parse(item.arguments || '{}');
    const learnName = mcpToolName(item, LEARN_GROUNDING_POLICY.serverLabel);
    if (learnName) {
      return approvedLearnRequest(learnName, args)
        ? { approve: true, reason: 'Read-only official Learn grounding using an approved public topic or canonical article; no customer-model content.' }
        : { approve: false, reason: 'Learn grounding permits only approved generic queries and canonical article URLs. Do not send customer names, IDs, expressions, values or extra parameters to the public endpoint.' };
    }
    const request = args && typeof args === 'object' && 'request' in args ? args.request : undefined;
    const operation = request && typeof request === 'object' && 'operation' in request ? request.operation : undefined;
    const name = mcpToolName(item, 'powerbi_modeling');
    if (['connection_operations', 'dax_query_operations'].includes(name ?? '')
      && operation === 'Help') {
      return { approve: true, reason: 'Read-only MCP Help/schema inspection; no customer resource access.' };
    }
  } catch {
    // Malformed requests are denied, never interpreted as an implicit approval.
  }
  return { approve: false, reason: 'Direct Foundry-identity source access is not approved. Use the app-authenticated run_dax tool for the selected model; source writes and cache clearing are prohibited.' };
}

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
  /** Native runtime only: fresh conversations allowed after a stalled response (rebuilt through restartInput). */
  maxRestarts?: number;
  restartInput?: () => string;
  /**
   * Native runtime only: a status line appended to every tool result of a round (the harness refuses text next to tool results),
   * e.g. how much time is left, so the agent can wrap up before the step ends. Return an empty string to add nothing.
   */
  statusLine?: () => string;
  /** Native runtime only: tuning hooks for how long one response may stay in progress and how often it is polled. */
  stallMs?: number;
  pollMs?: number;
  /** Native runtime only: told what the loop is doing (a round asked, answered, tools running), for the step trace; `unusual` marks a repeated request or a restart. */
  onProgress?: (event: string, unusual?: boolean) => void;
  /**
   * Told the tokens of every completed response as it arrives, so that a run that fails or is restarted still accounts for what it spent
   * (the same tokens are summed in the usage of the result of a run that finishes).
   */
  onUsage?: (usage: TokenUsage) => void;
  /** Native runtime only: a conversation of an earlier run to go on in: `input` is then what to say next in it, and `restartInput` (the whole task) is what a new conversation gets when that one is gone. */
  conversationId?: string;
  /**
   * Native runtime only: asked once the step is done (`stopWhen`): true keeps its conversation to be gone on in later. A conversation that is owed tool results accepts no new
   * input, so the results are handed back and the agent's closing answer is read (one more round) before the run ends.
   */
  keepOpen?: () => boolean;
  /** Native runtime only: how long a request may go unanswered before it is asked again, and how long one may take before it is reported. */
  requestMs?: number;
  slowRequestMs?: number;
  /** Native runtime only: the first wait before a run that the model deployment rate limited is repeated (4 s by default; the nth repeat waits n times as long). */
  throttleMs?: number;
}): Promise<RunResult> {
  if (client.runtime === 'copilot') return await runCopilotAgent(client, options);
  return await withinDeadline(options.timeoutMs, async (signal) => {
    const deadline = Date.now() + options.timeoutMs;
    const handlers = options.tools ?? {};
    const toolCalls: string[] = [];
    const usage = noUsage();
    const result = (text: string, round: number): RunResult => ({ text, rounds: round, toolCalls, ...(usage.responses ? { usage } : {}) });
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
      const used = usageOf(response);
      if (used) {
        addUsage(usage, used);
        try { options.onUsage?.(used); } catch { /* accounting is best effort */ }
      }
      previous = typeof response.id === 'string' ? response.id : undefined;
      if (!Array.isArray(response.output)) throw new Error('Foundry returned no agent output.');
      const items = response.output as OutputItem[];
      const calls = items.filter((item) => item.type === 'function_call' && item.call_id && item.name);
      if (!calls.length) return result(outputText(items), round);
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
      if (options.stopWhen?.()) return result('DONE', round);
    }
    throw new Error('The agent used too many tool rounds without finishing. Run the check again.');
  });
}

const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled', 'incomplete']);
/** Time reserved at the end of a step to cancel an unfinished response before the hard deadline. */
const CANCEL_RESERVE_MS = 12_000;

class NativeRequestError extends Error {}

/** One short, abortable request to the native harness endpoint; transient failures are retried. */
async function nativeRequest(client: FoundryClient, method: 'GET' | 'POST', path: string, signal: AbortSignal, options: { attempts?: number; timeoutMs?: number } = {}): Promise<Record<string, unknown>> {
  const attempts = options.attempts ?? 3;
  const token = await client.getToken();
  let lastError: unknown;
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(`${client.endpoint}${path}`, {
        method,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', 'Foundry-Features': 'MicrosoftCopilot=V1Preview' },
        ...(method === 'POST' ? { body: '{}' } : {}),
        signal: AbortSignal.any([signal, AbortSignal.timeout(options.timeoutMs ?? 20_000)]),
      });
      const body: unknown = await response.json().catch(() => undefined);
      if (response.ok && body && typeof body === 'object' && !Array.isArray(body)) return body as Record<string, unknown>;
      const message = `Foundry request failed: ${messageFrom(body, response.status)}`;
      if (response.status !== 429 && response.status < 500) throw new NativeRequestError(message);
      lastError = new Error(message);
    } catch (error) {
      if (error instanceof NativeRequestError) throw error;
      signal.throwIfAborted();
      lastError = error;
    }
    if (attempt >= attempts) throw lastError instanceof Error ? lastError : new Error('Foundry request failed.');
    await sleep(Math.min(500 * 2 ** attempt, 3000), undefined, { signal });
  }
}

/** A native response that stayed in progress far longer than any healthy turn and had to be cancelled. */
class StalledResponseError extends Error {}

/** A run the model deployment turned away because it had no tokens left for the moment (`rate_limit_exceeded`). The harness does not repeat it, so the app does. */
class ThrottledResponseError extends Error {}

/** The first wait before a rate limited run is repeated; the nth wait is n times as long, and a random share of it is added so that parallel runs do not come back together. */
const THROTTLE_WAIT_MS = 4_000;
/** Repetitions of one run that was rate limited; the waits add up to about 84 s, which the deadline of the step has to leave room for. */
const MAX_THROTTLE_REPEATS = 6;

function isRateLimited(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  return code === 'rate_limit_exceeded' || (typeof message === 'string' && /\brate.?limit/i.test(message));
}

/** A healthy harness turn takes seconds, but one that digests large tool results can take 40 s or more; the preview occasionally keeps a response open forever. */
const STALL_MS = 55_000;
/**
 * How long to wait before looking again at a response that is still running. A turn takes 7 to 30 s and every look costs a request of its own (about a second), so the
 * wait before noticing that a turn has ended is half a look on average: the first looks are close together, and a long turn is not asked about every instant.
 */
export const pollWait = (poll: number): number => Math.min(500 + poll * 250, 2_000);
/** A restart needs a fresh conversation start-up plus at least one round, so do not begin one with less time left. */
const MIN_RESTART_MS = 40_000;
/** The rounds a step that keeps its conversation open may spend handing its results back before it ends anyway (see `keepOpen`). */
const MAX_CLOSING_ROUNDS = 2;

/**
 * Waits for a background response to reach a terminal state by polling short requests, so a stalled
 * connection can never hang the function. An unfinished response is cancelled before the step ends (or once it
 * has clearly stalled) so it cannot keep running or hold its conversation after the app has given up on it.
 */
async function settleResponse(client: FoundryClient, base: string, submitted: Record<string, unknown>, deadline: number, signal: AbortSignal, options: { stallMs: number; pollMs?: number }): Promise<Record<string, unknown>> {
  const id = typeof submitted.id === 'string' ? submitted.id : '';
  const hardLimit = deadline - CANCEL_RESERVE_MS;
  const limit = Math.min(Date.now() + options.stallMs, hardLimit);
  let response = submitted;
  for (let poll = 0; !(typeof response.status === 'string' && TERMINAL_STATUSES.has(response.status)); poll++) {
    if (!id) throw new Error('The Copilot harness returned no response ID.');
    if (Date.now() >= limit) {
      await nativeRequest(client, 'POST', `${base}/responses/${encodeURIComponent(id)}/cancel?api-version=v1`, AbortSignal.timeout(8_000), { attempts: 1, timeoutMs: 8_000 })
        .catch(() => undefined);
      throw Date.now() >= hardLimit
        ? new Error('The agent did not finish within the time available for one step. Completed results are saved; run the check again.')
        : new StalledResponseError('The agent response stalled and was cancelled.');
    }
    await sleep(options.pollMs ?? pollWait(poll), undefined, { signal });
    response = await nativeRequest(client, 'GET', `${base}/responses/${encodeURIComponent(id)}?api-version=v1`, signal, { attempts: 2, timeoutMs: 10_000 });
  }
  return response;
}

async function runCopilotAgent(client: FoundryClient, options: {
  agent: string; input: string; tools?: Record<string, ToolHandler>; timeoutMs: number; maxRounds?: number; stopWhen?: () => boolean;
  /** Fresh conversations allowed after a stalled response; the replacement prompt comes from restartInput. */
  maxRestarts?: number; restartInput?: () => string; stallMs?: number; pollMs?: number; statusLine?: () => string;
  onProgress?: (event: string, unusual?: boolean) => void;
  onUsage?: (usage: TokenUsage) => void;
  /** A conversation of an earlier run to go on in: `input` is then what to say next in it, and `restartInput` (the whole task) is what a fresh conversation gets when that one is gone. */
  conversationId?: string;
  /** Asked once the step is done: whether its conversation is kept to be gone on in (see runAgent). */
  keepOpen?: () => boolean;
  /** Tuning hooks for how long a request may go unanswered and when a slow one is reported. */
  requestMs?: number; slowRequestMs?: number;
  /** The first wait before a run that the model deployment rate limited is repeated. */
  throttleMs?: number;
}): Promise<RunResult> {
  // What the step was last seen doing, so that running out of time can say where it was.
  let lastActivity = 'starting';
  return await withinDeadline(options.timeoutMs, async (signal) => {
    const deadline = Date.now() + options.timeoutMs;
    const base = `/agents/${encodeURIComponent(options.agent)}/endpoint/protocols/openai`;
    // Progress reports feed the step trace; they must never be able to fail a round.
    const progress = (event: string, unusual = false) => {
      lastActivity = event;
      try { options.onProgress?.(event, unusual); } catch { /* tracing is best effort */ }
    };
    const requests = (prefix: string): RequestOptions => ({
      requestMs: options.requestMs, slowMs: options.slowRequestMs, notify: (event) => progress(`${prefix}: ${event}`, true),
    });
    const startConversation = async (): Promise<string> => {
      const conversation = await post(client, `${base}/conversations?api-version=v1`, {}, deadline, signal, requests('conversation'));
      if (typeof conversation.id !== 'string' || !conversation.id) throw new Error('The Copilot harness returned no conversation ID.');
      return conversation.id;
    };
    let conversationId = options.conversationId ?? await startConversation();
    progress(options.conversationId ? 'conversation continued' : 'conversation started');
    // Set while the first request still goes to a conversation of an earlier run: if that conversation is gone, the step starts a fresh one from the whole task.
    let continued = options.conversationId !== undefined;
    let restarts = 0;
    let throttles = 0;
    // The rounds spent handing back the results of a step that is done and keeps its conversation open (see keepOpen).
    let closing = 0;
    let input: unknown = options.input;
    const toolCalls: string[] = [];
    const usage = noUsage();
    const finished = (text: string, round: number, reusable: boolean): RunResult => ({ text, rounds: round, toolCalls, conversationId, reusable, ...(usage.responses ? { usage } : {}) });
    for (let round = 1; round <= (options.maxRounds ?? 60); round++) {
      const roundStarted = Date.now();
      let response: Record<string, unknown>;
      try {
        progress(`round ${round}: asking the agent`);
        const submitted = await post(client, `${base}/responses?api-version=v1`, {
          conversation: conversationId, store: true, background: true, input,
        }, deadline, signal, requests(`round ${round}`));
        response = await settleResponse(client, base, submitted, deadline, signal, { stallMs: options.stallMs ?? STALL_MS, pollMs: options.pollMs });
        if (response.status === 'failed' && isRateLimited(response.error)) throw new ThrottledResponseError(messageFrom({ error: response.error }, 0));
        // The first response of a conversation that is gone on in may end as a failure of its own (it is owed tool results, say), and so may a closing round: the handler below
        // starts a new conversation for the first, and ends the step for the second.
        if ((continued || closing > 0) && response.status !== 'completed') throw new Error(`The Copilot harness run ${String(response.status)}: ${messageFrom({ error: response.error }, 0)}`);
      } catch (error) {
        // A closing round only leaves the conversation clean for the next step. When it fails the step has everything it came for, so it ends there, without keeping the conversation,
        // instead of starting another one for a task that has nothing left in it.
        if (closing > 0) {
          progress(`the closing round failed (${publicError(error).slice(0, 100)}): the conversation is not kept`, true);
          return finished('DONE', round, false);
        }
        if (error instanceof ThrottledResponseError) {
          throttles++;
          const wait = Math.round((options.throttleMs ?? THROTTLE_WAIT_MS) * Math.min(throttles, MAX_THROTTLE_REPEATS) * (1 + Math.random() * 0.5));
          // A run that already called application tools may only start again from a prompt that knows what is recorded; without one it would repeat their effects.
          const repeatable = options.restartInput !== undefined || !toolCalls.some((call) => !call.startsWith('restart:'));
          if (!repeatable || throttles > MAX_THROTTLE_REPEATS || deadline - Date.now() < wait + MIN_RESTART_MS) {
            throw new Error('The model deployment is out of capacity for the moment (rate limit exceeded). Completed results are saved; run the check again in a minute. If it keeps happening, the owner of the app can raise the capacity of the model deployment (see "Model quota" in the README).');
          }
          progress(`restart: the model deployment is rate limited, waiting ${Math.round(wait / 1000)}s (repeat ${throttles})`, true);
          toolCalls.push('restart:rate-limited');
          await sleep(wait, undefined, { signal });
          conversationId = await startConversation();
          continued = false;
          input = options.restartInput ? options.restartInput() : options.input;
          continue;
        }
        // The preview sometimes reports tool-call ids it never stored; like a stalled response, only a fresh conversation recovers.
        // So does a service that did not answer a request even when it was repeated.
        if (continued && error instanceof Error && !signal.aborted && !(error instanceof RequestTimedOutError) && !(error instanceof StalledResponseError) && deadline - Date.now() > MIN_RESTART_MS) {
          // The conversation of the earlier step could not be gone on in (it no longer exists, it is owed tool results, a response of it is still running): that is not a failure of this
          // step, which starts over in a new conversation from the whole task. If that one fails the same way, the failure is the step's.
          progress(`restart: the conversation of the earlier step could not be gone on in (${publicError(error).slice(0, 100)}), starting a new one`, true);
          toolCalls.push('restart:conversation-unusable');
          conversationId = await startConversation();
          continued = false;
          input = options.restartInput ? options.restartInput() : options.input;
          continue;
        }
        const silent = error instanceof RequestTimedOutError;
        const recoverable = silent || error instanceof StalledResponseError || (error instanceof Error && /unknown call ids/i.test(error.message));
        if (!recoverable) throw error;
        if (restarts >= (options.maxRestarts ?? 0) || deadline - Date.now() < (silent ? MIN_RESTART_AFTER_SILENCE_MS : MIN_RESTART_MS)) {
          throw silent ? error : new Error('The agent stopped responding. Completed results are saved; run the check again.');
        }
        restarts++;
        const reason = silent ? 'Foundry did not answer a request' : error instanceof StalledResponseError ? 'the response stalled' : 'tool-call ids were lost';
        progress(`restart ${restarts}: ${reason}`, true);
        toolCalls.push('restart:stalled-response');
        if (process.env.SMC_TRACE) console.log(`  native round ${round}: ${reason} after ${((Date.now() - roundStarted) / 1000).toFixed(0)}s; restarting in a new conversation (${restarts})`);
        conversationId = await startConversation();
        continued = false;
        input = options.restartInput ? options.restartInput() : options.input;
        continue;
      }
      if (response.status !== 'completed') throw new Error(`The Copilot harness run ${String(response.status)}: ${messageFrom({ error: response.error }, 0)}`);
      continued = false;
      const used = usageOf(response);
      if (used) {
        addUsage(usage, used);
        try { options.onUsage?.(used); } catch { /* accounting is best effort */ }
      }
      if (!Array.isArray(response.output)) throw new Error('The Copilot harness returned no output.');
      const asked = (response.output as OutputItem[]).filter((item) => ['function_call', 'mcp_approval_request', 'mcp_call'].includes(item.type ?? '') && item.name).map((item) => item.name);
      progress(`round ${round}: answered in ${Math.round((Date.now() - roundStarted) / 1000)}s${asked.length ? ` (${asked.join(', ')})` : ''}`);
      const items = response.output as OutputItem[];
      if (process.env.SMC_TRACE) {
        const names = items.filter((item) => ['function_call', 'mcp_approval_request', 'mcp_call'].includes(item.type ?? '')).map((item) => `${item.type}:${item.name}`);
        console.log(`  native round ${round}: ${((Date.now() - roundStarted) / 1000).toFixed(1)}s ${names.join(',')}`);
      }
      const handled = new Set(items.filter((item) => item.type === 'function_call_output').map((item) => item.call_id));
      toolCalls.push(...items.filter((item) => item.type === 'mcp_call' && item.name).map((item) => `mcp:${item.name}`));
      toolCalls.push(...items.filter((item) => item.type === 'function_call' && item.name && handled.has(item.call_id)).map((item) => `harness:${item.name}`));
      const calls = items.filter((item) => item.type === 'function_call' && item.name && item.call_id && !handled.has(item.call_id));
      const approvals = items.filter((item) => item.type === 'mcp_approval_request' && item.id);
      if (!calls.length && !approvals.length) {
        // A conversation that is gone on in can answer a new step with the closing word of the earlier ones (DONE) and do nothing: no tool was asked for, so nothing was recorded.
        // That is the conversation's failing, not the checks', so the step starts over in a new conversation from the whole task, as it does when the conversation cannot be gone on in.
        if (round === 1 && options.conversationId !== undefined && options.restartInput && deadline - Date.now() > MIN_RESTART_MS) {
          progress('restart: the agent answered the conversation of the earlier step without doing the work, starting a new one', true);
          toolCalls.push('restart:conversation-unusable');
          conversationId = await startConversation();
          input = options.restartInput();
          continue;
        }
        return finished(outputText(items), round, true);
      }
      if (calls.length) progress(`round ${round}: running ${calls.map((call) => String(call.name)).join(', ')}`);
      const outputs = await Promise.all(calls.map(async (call) => {
        const name = String(call.name);
        toolCalls.push(name);
        let output: string;
        try {
          signal.throwIfAborted();
          const args: unknown = JSON.parse(call.arguments || '{}');
          if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('Tool arguments must be a JSON object.');
          const handler = options.tools?.[name];
          if (!handler) throw new Error(`The application does not expose tool ${name}. Use only the harness skill tool and the application tools you were given; Skill files cannot be opened.`);
          output = await handler(args as Record<string, unknown>, signal);
        } catch (error) {
          signal.throwIfAborted();
          console.error(`Native application tool failed: ${name}${process.env.SMC_TRACE ? `: ${publicError(error).slice(0, 300)}` : ''}`);
          output = `Tool error: ${publicError(error)}`;
        }
        return { type: 'function_call_output', call_id: call.call_id, output: output.slice(0, 60_000) };
      }));
      if (calls.length) progress(`round ${round}: tools finished`);
      if (options.stopWhen?.()) {
        // A conversation that is gone on in later takes no new input while it is owed tool results (the harness says "Pending function calls require function_call_output"),
        // so a step that keeps it open hands the results back and reads the agent's closing answer, one more round, instead of ending with them unanswered.
        if (!options.keepOpen?.() || ++closing > MAX_CLOSING_ROUNDS) return finished('DONE', round, false);
      }
      const status = options.statusLine?.();
      if (status) {
        if (process.env.SMC_TRACE) console.log(`  status line: ${status.slice(0, 120)}`);
        for (const output of outputs) output.output = `${output.output}\n\n${status}`;
      }
      input = [
        ...outputs,
        ...approvals.map((approval) => ({
          type: 'mcp_approval_response', approval_request_id: approval.id, ...nativeMcpApproval(approval),
        })),
      ];
    }
    throw new Error('The Copilot harness used too many application tool rounds without finishing.');
  }, () => `This step timed out (last activity: ${lastActivity}). Saved results are safe; retry the unfinished check.`);
}

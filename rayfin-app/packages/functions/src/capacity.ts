import { CAPACITY_LIMIT_TEXT, isCapacityLimit } from './core/capacity.js';
import { parseModelUrl } from './core/fabric.js';
import type { StoreContext } from './store.js';
import { requiredUserAuth, validateUserToken } from './userAuth.js';

const POWER_BI_API = 'https://api.powerbi.com/v1.0/myorg';
/** One query that reads nothing: it asks the capacity for the least that it can be asked for. */
const PROBE_QUERY = 'EVALUATE ROW("ok", 1)';
const PROBE_TIMEOUT_MS = 28_000;
/**
 * A query like that answers in a second or two. One that takes this long was held back: Fabric delays the requests of a capacity that is close to its limits by
 * 20 s, and a model that nobody has queried for a while also takes a moment to load, so this is advice and never a reason to refuse a run.
 */
export const SLOW_AFTER_MS = 15_000;

/**
 * ok: the capacity answered at once. slow: it answered late, or not at all within the time. limited: Fabric refused the query because the capacity is over its
 * limits. unknown: Power BI answered for another reason (the person may lack the Build permission), which says nothing about the capacity.
 */
export type CapacityState = 'ok' | 'slow' | 'limited' | 'unknown';

export interface CapacityDeps { fetch: typeof fetch; now(): number }
const realDeps: CapacityDeps = { fetch: (input, init) => fetch(input, init), now: () => Date.now() };

/**
 * Asks Power BI for the least that it can be asked for, as the signed-in person, and says whether the capacity that serves the model accepted it. The
 * database is not used, so the answer is there even when the database is what the capacity refuses; nothing is read, stored or logged. Fabric tells a
 * capacity that is over its limits in its own words, which is the only certain sign: the other states are advice.
 */
export async function capacityCheck(ctx: Pick<StoreContext, 'Secrets'>, modelUrl: string, userToken: string, deps: CapacityDeps = realDeps): Promise<string> {
  validateUserToken(userToken, requiredUserAuth(ctx));
  if (typeof modelUrl !== 'string' || !modelUrl.trim() || modelUrl.length > 2048) throw new Error('Select a semantic model first.');
  const target = parseModelUrl(modelUrl);
  const started = deps.now();
  const answer = (state: CapacityState, reason?: string) => JSON.stringify({ state, ms: Math.max(0, deps.now() - started), ...(reason ? { reason } : {}) });
  let response: Response;
  try {
    response = await deps.fetch(`${POWER_BI_API}/groups/${target.workspaceId}/datasets/${target.modelId}/executeQueries`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${userToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ queries: [{ query: PROBE_QUERY }], serializerSettings: { includeNulls: true } }),
      signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
    });
  } catch {
    return answer('slow', `Power BI did not answer within ${Math.round(PROBE_TIMEOUT_MS / 1000)} s.`);
  }
  const text = await response.text().catch(() => '');
  if (isCapacityLimit(text)) return answer('limited', CAPACITY_LIMIT_TEXT);
  if (response.ok) return deps.now() - started >= SLOW_AFTER_MS ? answer('slow', 'Power BI took a long time to answer a query that reads nothing.') : answer('ok');
  return answer('unknown', `Power BI answered HTTP ${response.status}.`);
}

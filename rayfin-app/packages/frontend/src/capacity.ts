/**
 * What the pages say when Fabric refuses requests because the capacity is over its limits (Fabric calls it throttling), and how they read the answer of the
 * capacity probe. The pattern and the text mirror core/capacity.js of the functions package, which words every server error the same way: a test of the
 * repository holds the two together.
 */
export const CAPACITY_LIMIT = /(?:organization'?s|Fabric)\b[^.]{0,40}\bcapacity\b[^.]{0,60}\bexceeded its limits|reaching capacity limits|\bCapacityLimitExceeded\b|\bPFE_FABRIC_THROTTLED\b|Fabric capacity is over its limits/i;

export const CAPACITY_LIMIT_TEXT = 'The Fabric capacity is over its limits, so Fabric is refusing requests for now. It recovers by itself (minutes to a few hours): try again then, or ask its administrator to scale it up or to give this app a capacity of its own.';

/** The tag of an evaluation question that was not asked because the capacity refused its queries; it is no verdict on the model. */
export const CAPACITY_TAG = 'capacity-limit';

/** @param value an error, or the text of one */
export const isCapacityLimit = (value: unknown): boolean => CAPACITY_LIMIT.test(value instanceof Error ? value.message : typeof value === 'string' ? value : '');

/**
 * What Power BI says, and what the pages say, when it blocks the requests of the account because they come too often. It is a limit of the account, not of the
 * capacity, so nobody can scale anything up: the block has to lift. The pattern and the text mirror core/capacity.js of the functions package, as above.
 */
export const QUERY_BLOCK = /blocked by the upstream service|\bRequestBlocked\b|The Power BI query service is blocking the requests/i;

export const QUERY_BLOCK_TEXT = 'The Power BI query service is blocking the requests of this app for now: it limits how often one account may ask. The block lifts by itself, after a few minutes and sometimes a few hours. Do not start another review or evaluation meanwhile; try again later.';

/** The tag of an evaluation question that was not asked because Power BI blocked the account; it is no verdict on the model. */
export const QUERY_BLOCK_TAG = 'query-blocked';

/** @param value an error, or the text of one */
export const isQueryBlock = (value: unknown): boolean => QUERY_BLOCK.test(value instanceof Error ? value.message : typeof value === 'string' ? value : '');

/** The words that tell a person why a question was not asked, by the tag of the refusal; undefined for any other tag. */
export const refusalText = (tags: readonly string[]): string | undefined => (tags.includes(QUERY_BLOCK_TAG) ? QUERY_BLOCK_TEXT : tags.includes(CAPACITY_TAG) ? CAPACITY_LIMIT_TEXT : undefined);

/** A run that stopped because the capacity refuses requests; its message already says what to do next. */
export class CapacityLimitError extends Error {}

/**
 * ok: the capacity answered at once. slow: it answered late, or not at all within the time. limited: Fabric refused the query because the capacity is over
 * its limits. unknown: Power BI answered for another reason, which says nothing about the capacity.
 */
export type CapacityState = 'ok' | 'slow' | 'limited' | 'unknown';
export interface CapacityProbe { state: CapacityState; ms: number }

/** Reads what the capacity probe of the server answers; anything that is not one of its answers is "unknown". */
export function capacityProbeFrom(value: unknown): CapacityProbe {
  const raw: unknown = typeof value === 'string' ? JSON.parse(value) : value;
  const entry = raw && typeof raw === 'object' ? raw as Record<string, unknown> : {};
  const state = entry.state === 'ok' || entry.state === 'slow' || entry.state === 'limited' ? entry.state : 'unknown';
  return { state, ms: typeof entry.ms === 'number' && Number.isFinite(entry.ms) ? Math.max(0, entry.ms) : 0 };
}

/** How long the page waits for the probe: a little more than the server waits for Power BI (28 s). */
export const CAPACITY_PROBE_TIMEOUT_MS = 40_000;

/**
 * What Fabric says when the capacity that serves a request has used more than it may (Fabric calls it throttling: first it delays interactive requests by
 * 20 s, then it refuses them until the capacity has paid back what it owes). Power BI answers a query with the first wording, a model that cannot be
 * loaded gets the second, and the REST APIs name the error code (`PFE_FABRIC_THROTTLED` for a model that cannot be exported, as seen on 2026-11-12;
 * `CapacityLimitExceeded` for the others). The text that this app shows for it (`CAPACITY_LIMIT_TEXT`) is recognised too, so that a message that was
 * already put into plain words is still known for what it is.
 * https://learn.microsoft.com/en-us/fabric/enterprise/throttling
 */
export const CAPACITY_LIMIT = /(?:organization'?s|Fabric)\b[^.]{0,40}\bcapacity\b[^.]{0,60}\bexceeded its limits|reaching capacity limits|\bCapacityLimitExceeded\b|\bPFE_FABRIC_THROTTLED\b|Fabric capacity is over its limits/i;

/**
 * What a person reads when Fabric refuses requests because the capacity is over its limits. It says what to do, because the usual reaction (trying again at
 * once, again and again) only makes the capacity pay back more slowly. The page shows the same words (`CAPACITY_LIMIT_TEXT` of the frontend).
 */
export const CAPACITY_LIMIT_TEXT = 'The Fabric capacity is over its limits, so Fabric is refusing requests for now. It recovers by itself (minutes to a few hours): try again then, or ask its administrator to scale it up or to give this app a capacity of its own.';

/** The tag of a question that was not asked because the capacity refused its queries; it is no verdict on the model. */
export const CAPACITY_TAG = 'capacity-limit';

/** @param {unknown} value an error, or the text of one */
export function isCapacityLimit(value) {
  return CAPACITY_LIMIT.test(value instanceof Error ? value.message : typeof value === 'string' ? value : '');
}

/** A request that Fabric refused because the capacity is over its limits. */
export class CapacityLimitError extends Error {
  /** @param {string} [message] what a person reads; the words of the capacity unless a subclass says otherwise */
  constructor(message = CAPACITY_LIMIT_TEXT) {
    super(message);
    this.name = 'CapacityLimitError';
  }
}

/**
 * What Power BI says when it refuses the requests of one account because they come too often: HTTP 429, the error code `RequestBlocked` and "Request is blocked by
 * the upstream service until: ..." (JSON-RPC code -32002). It is a limit of the account, not of the capacity, and it can last much longer than the two minutes that
 * the message gives, so the time in it is no promise. The text that this app shows for it (`QUERY_BLOCK_TEXT`) is recognised too.
 */
export const QUERY_BLOCK = /blocked by the upstream service|\bRequestBlocked\b|The Power BI query service is blocking the requests/i;

/**
 * What a person reads when Power BI blocks the requests of the account. Nobody can scale anything up here: the block has to lift, and every request that is made
 * meanwhile is refused too, so it says to wait. The page shows the same words (`QUERY_BLOCK_TEXT` of the frontend).
 */
export const QUERY_BLOCK_TEXT = 'The Power BI query service is blocking the requests of this app for now: it limits how often one account may ask. The block lifts by itself, after a few minutes and sometimes a few hours. Do not start another review or evaluation meanwhile; try again later.';

/** The tag of a question that was not asked because Power BI blocked the account; it is no verdict on the model. */
export const QUERY_BLOCK_TAG = 'query-blocked';

/** @param {unknown} value an error, or the text of one */
export function isQueryBlock(value) {
  return QUERY_BLOCK.test(value instanceof Error ? value.message : typeof value === 'string' ? value : '');
}

/**
 * A request that Power BI blocked. It stops a run exactly as a capacity that is over its limits does (every request after it is refused too, and asking keeps the
 * block alive), so it is one of its kind; only the words and the tag differ.
 */
export class QueryBlockedError extends CapacityLimitError {
  constructor() {
    super(QUERY_BLOCK_TEXT);
    this.name = 'QueryBlockedError';
  }
}

/**
 * The tag of a question that was not asked because of this refusal.
 * @param {unknown} error
 */
export const refusalTag = (error) => (error instanceof QueryBlockedError ? QUERY_BLOCK_TAG : CAPACITY_TAG);

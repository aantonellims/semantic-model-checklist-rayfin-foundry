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
  constructor() {
    super(CAPACITY_LIMIT_TEXT);
    this.name = 'CapacityLimitError';
  }
}

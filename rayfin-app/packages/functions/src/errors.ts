import { CAPACITY_LIMIT_TEXT, isCapacityLimit } from './core/capacity.js';

// Fabric's own wording when the capacity behind a workspace is paused or unreachable. It is the most common reason a model cannot be read.
const CAPACITY_UNAVAILABLE = /Premium capacity connection health issue|CapacityNotActive|capacity\b[^.]{0,40}\b(?:paused|suspended|not active|inactive)/i;

// What Node says when a request got no answer at all (the connection was reset or dropped): it names no service and no way forward.
const CONNECTION_LOST = /^(?:TypeError:\s*)?fetch failed$/i;

export function publicError(error: unknown): string {
  const message = error instanceof Error ? error.message : 'The operation failed unexpectedly.';
  // A capacity that is over its limits is not one that is paused: it needs another answer (wait, do not try again at once).
  if (isCapacityLimit(message)) return CAPACITY_LIMIT_TEXT;
  if (CAPACITY_UNAVAILABLE.test(message)) {
    return 'The Fabric capacity that hosts this model is paused or not reachable, so Fabric could not read the model. Resume the capacity, or choose a model in a workspace on an active capacity.';
  }
  if (CONNECTION_LOST.test(message.trim())) return 'The connection to a service dropped before it answered, usually for a moment. Nothing that was saved is lost: run the step again.';
  return message
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[redacted token]')
    .replace(/((?:client_secret|access_token|refresh_token|password)\s*[=:]\s*["']?)[^"'&\s,}]+/gi, '$1[redacted]')
    .slice(0, 600);
}

/** The validity window that the Rayfin access token declares for itself, in seconds since the epoch. */
export interface TokenWindow { issuedAt?: number; expiresAt?: number }

/**
 * Reads when the invocation's access token was issued and when it expires. The token is the caller's Rayfin session as it was when the
 * call was made: a function cannot renew it, so a step that outlasts it loses access to the database part-way through.
 */
export function tokenWindow(token: string): TokenWindow {
  try {
    const claims: unknown = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'));
    if (!claims || typeof claims !== 'object' || Array.isArray(claims)) return {};
    const { iat, exp } = claims as { iat?: unknown; exp?: unknown };
    return {
      issuedAt: typeof iat === 'number' && Number.isFinite(iat) ? iat : undefined,
      expiresAt: typeof exp === 'number' && Number.isFinite(exp) ? exp : undefined,
    };
  } catch {
    return {};
  }
}

/** One line for the step trace: how long the session token still has, never the token itself. */
export function describeTokenWindow(token: string, now = Date.now()): string {
  const { issuedAt, expiresAt } = tokenWindow(token);
  if (expiresAt === undefined) return 'session token: no expiry declared';
  const left = Math.round(expiresAt - now / 1000);
  const total = issuedAt === undefined ? '' : ` of ${Math.round(expiresAt - issuedAt)}s`;
  return `session token: ${left}s left${total}`;
}

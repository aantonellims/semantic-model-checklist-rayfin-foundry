export function publicError(error: unknown): string {
  const message = error instanceof Error ? error.message : 'The operation failed unexpectedly.';
  return message
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[redacted token]')
    .replace(/((?:client_secret|access_token|refresh_token|password)\s*[=:]\s*["']?)[^"'&\s,}]+/gi, '$1[redacted]')
    .slice(0, 600);
}

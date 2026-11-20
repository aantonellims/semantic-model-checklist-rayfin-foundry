import { createHash, randomUUID } from 'node:crypto';
import type { RayfinContext } from '@microsoft/fabric-user-data-functions';
import type { UniversalAppSchema } from '@rayfin-app/shared';
import { pool, withRetry } from './resilience.js';

export type StoreContext = Pick<RayfinContext<UniversalAppSchema>, 'getDataClient' | 'accessToken' | 'Secrets'>;

/** Stable UUID-shaped id so a (run, item) pair always maps to the same row and writes stay idempotent. */
export function deterministicId(seed: string): string {
  const digest = createHash('sha256').update(seed).digest('hex').slice(0, 32);
  return `${digest.slice(0, 8)}-${digest.slice(8, 12)}-4${digest.slice(13, 16)}-8${digest.slice(17, 20)}-${digest.slice(20)}`;
}

export function ownerId(ctx: StoreContext): string {
  const claims: unknown = JSON.parse(Buffer.from(ctx.accessToken.split('.')[1] ?? '', 'base64url').toString('utf8'));
  if (!claims || typeof claims !== 'object' || !('sub' in claims) || typeof claims.sub !== 'string' || !claims.sub) {
    throw new Error('The authenticated invocation has no valid user subject.');
  }
  // Match Rayfin Auth's managed-hosting user.id, not the hierarchical FMI subject.
  const managed = ('idtyp' in claims && claims.idtyp === 'fmi') || claims.sub.includes('/users/');
  const id = managed ? claims.sub.split('/').filter(Boolean).at(-1) : claims.sub;
  if (!id || id.length > 200 || (managed && id === 'users')) {
    throw new Error('The authenticated invocation has no valid user subject.');
  }
  return id;
}

export async function readArtifact(ctx: StoreContext, referenceId: string, name: string): Promise<string> {
  return (await readArtifactStamped(ctx, referenceId, name)).content;
}

/** The artifact, or undefined when there is none; any other problem (an incomplete artifact, for one) is raised. */
export async function readArtifactOptional(ctx: StoreContext, referenceId: string, name: string): Promise<string | undefined> {
  try {
    return await readArtifact(ctx, referenceId, name);
  } catch (error) {
    if (error instanceof Error && /artifact is not available\.$/.test(error.message)) return undefined;
    throw error;
  }
}

/**
 * The artifact, and the id of its first stored part: that id changes whenever the artifact is replaced, so it says which copy was read. A caller that
 * remembers what it worked out from a copy keeps it under that id, and so can never take what it read before a replacement for the new copy.
 */
export async function readArtifactStamped(ctx: StoreContext, referenceId: string, name: string): Promise<{ content: string; stamp: string }> {
  const data = ctx.getDataClient();
  const parts: { id: string; part: number; content: string }[] = [];
  let cursor: string | undefined;
  for (;;) {
    const after = cursor;
    const page = await withRetry(`read ${name}`, () => {
      let query = data.AgentArtifact.select(['id', 'part', 'content'])
        .where({ referenceId: { eq: referenceId }, name: { eq: name } }).orderBy({ part: 'asc' }).first(100);
      if (after) query = query.after(after);
      return query.executePaginated();
    });
    parts.push(...page.items);
    if (parts.length > 3000) throw new Error('Stored artifact exceeds the application size limit.');
    if (!page.hasNextPage) break;
    if (!page.endCursor) throw new Error('The artifact query returned an invalid continuation cursor.');
    cursor = page.endCursor;
  }
  if (!parts.length) throw new Error(`The requested ${name} artifact is not available.`);
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].part !== i) throw new Error('The stored artifact is incomplete. Retry the operation.');
  }
  return { content: parts.map((part) => part.content).join(''), stamp: parts[0].id };
}

/** How many rows of one artifact are written at a time: enough to hide the round trips, few enough not to crowd a slow service. */
const WRITE_LANES = 6;

/**
 * Replaces the artifact. Every attempt starts from what is stored at that moment, so an attempt that is repeated after a call that did not
 * answer (which may still complete) leaves one complete copy, never a mixture. A caller that already abandons slow writes by itself passes
 * `tries: 1`, so that its abandoned write does not go on repeating itself behind its back.
 */
export async function writeArtifact(
  ctx: StoreContext, referenceId: string, name: string, content: string, options: { tries?: number; quiet?: boolean } = {},
): Promise<void> {
  if (!content || content.length > 8_000_000) throw new Error('Artifact is empty or exceeds the application size limit.');
  const data = ctx.getDataClient();
  const owner_id = ownerId(ctx);
  const chunks: { part: number; content: string }[] = [];
  for (let offset = 0; offset < content.length; offset += 4000) chunks.push({ part: offset / 4000, content: content.slice(offset, offset + 4000) });
  await withRetry(`write ${name}`, async () => {
    const existing = await data.AgentArtifact.select(['id'])
      .where({ referenceId: { eq: referenceId }, name: { eq: name } }).first(3000).execute();
    await pool(existing, WRITE_LANES, (row) => data.AgentArtifact.delete({ id: row.id }));
    await pool(chunks, WRITE_LANES, (chunk) => data.AgentArtifact.create({ id: randomUUID(), owner_id, referenceId, name, ...chunk }));
  }, { kind: 'write', tries: options.tries, quiet: options.quiet });
}

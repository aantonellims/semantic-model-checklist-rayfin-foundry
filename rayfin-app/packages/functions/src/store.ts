import { createHash, randomUUID } from 'node:crypto';
import type { RayfinContext } from '@microsoft/fabric-user-data-functions';
import type { UniversalAppSchema } from '@rayfin-app/shared';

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
  const data = ctx.getDataClient();
  const parts: { part: number; content: string }[] = [];
  let cursor: string | undefined;
  for (;;) {
    let query = data.AgentArtifact.select(['id', 'part', 'content'])
      .where({ referenceId: { eq: referenceId }, name: { eq: name } }).orderBy({ part: 'asc' }).first(100);
    if (cursor) query = query.after(cursor);
    const page = await query.executePaginated();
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
  return parts.map((part) => part.content).join('');
}

export async function writeArtifact(ctx: StoreContext, referenceId: string, name: string, content: string): Promise<void> {
  if (!content || content.length > 8_000_000) throw new Error('Artifact is empty or exceeds the application size limit.');
  const data = ctx.getDataClient();
  const existing = await data.AgentArtifact.select(['id'])
    .where({ referenceId: { eq: referenceId }, name: { eq: name } }).first(3000).execute();
  for (const row of existing) await data.AgentArtifact.delete({ id: row.id });
  const owner_id = ownerId(ctx);
  for (let offset = 0; offset < content.length; offset += 4000) {
    await data.AgentArtifact.create({
      id: randomUUID(), owner_id, referenceId, name,
      part: offset / 4000, content: content.slice(offset, offset + 4000),
    });
  }
}

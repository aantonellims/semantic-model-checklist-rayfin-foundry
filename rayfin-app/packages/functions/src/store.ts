import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from 'node:crypto';
import type { RayfinContext } from '@microsoft/fabric-user-data-functions';
import type { UniversalAppSchema } from '@rayfin-app/shared';

export type StoreContext = Pick<RayfinContext<UniversalAppSchema>, 'getDataClient' | 'accessToken' | 'Secrets'>;

export async function readSession(ctx: StoreContext, id: string) {
  // Rayfin 1.36.2 findById() selects only the primary key.
  const rows = await ctx.getDataClient().AgentSession.select([
    'id', 'status', 'login', 'userCode', 'verificationUri', 'message', 'updatedAt',
  ]).where({ id: { eq: id } }).first(1).execute();
  return rows[0];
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

export function sealProfile(ctx: StoreContext, sessionId: string, bytes: Uint8Array): string {
  const key = Buffer.from(ctx.Secrets.PROFILE_ENCRYPTION_KEY, 'base64');
  if (key.length !== 32) throw new Error('The app profile encryption key is not configured correctly.');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`${ownerId(ctx)}:${sessionId}`));
  const ciphertext = Buffer.concat([cipher.update(bytes), cipher.final()]);
  return JSON.stringify({ iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), data: ciphertext.toString('base64') });
}

export function openProfile(ctx: StoreContext, sessionId: string, envelope: string): Uint8Array {
  const sealed: unknown = JSON.parse(envelope);
  if (!sealed || typeof sealed !== 'object' || !('iv' in sealed) || !('tag' in sealed) || !('data' in sealed)
    || typeof sealed.iv !== 'string' || typeof sealed.tag !== 'string' || typeof sealed.data !== 'string') {
    throw new Error('Stored GitHub sign-in is invalid. Sign in again.');
  }
  const key = Buffer.from(ctx.Secrets.PROFILE_ENCRYPTION_KEY, 'base64');
  const decipher = createDecipheriv('aes-256-gcm', key, Buffer.from(sealed.iv, 'base64'));
  decipher.setAAD(Buffer.from(`${ownerId(ctx)}:${sessionId}`));
  decipher.setAuthTag(Buffer.from(sealed.tag, 'base64'));
  return Buffer.concat([decipher.update(Buffer.from(sealed.data, 'base64')), decipher.final()]);
}

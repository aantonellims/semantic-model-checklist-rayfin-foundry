import { createHash } from 'node:crypto';

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

/**
 * Canonical fingerprint of a model definition: one hash over the (path, content hash) pairs sorted by path, so it depends
 * neither on the order of the parts nor on how they were transported. Text and base64 payloads of the same bytes give the same value.
 * @param {Iterable<[string, string | Uint8Array]>} entries path and content (text is hashed as UTF-8)
 */
export function fingerprintEntries(entries) {
  const rows = [...entries].map(([path, content]) => [String(path), sha256(typeof content === 'string' ? Buffer.from(content, 'utf8') : content)]);
  rows.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const hash = createHash('sha256');
  for (const [path, digest] of rows) hash.update(`${path}\n${digest}\n`);
  return hash.digest('hex');
}

/** @param {Map<string, string>} files decoded definition files */
export const fingerprintFiles = (files) => fingerprintEntries(files);

/** @param {{ path: string, payload: string, payloadType?: string }[]} parts raw definition parts as Fabric returns them */
export const fingerprintParts = (parts) => fingerprintEntries(
  parts.filter((part) => !part.payloadType || part.payloadType === 'InlineBase64').map((part) => [part.path, Buffer.from(part.payload, 'base64')]),
);

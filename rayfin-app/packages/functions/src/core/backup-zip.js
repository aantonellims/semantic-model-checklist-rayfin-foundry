import { strFromU8, strToU8, unzipSync, zipSync } from 'fflate';
import { ApplyError, LIMITS, backupManifest, decodePart, isSafePartPath, tampered, verifyPartsAgainstManifest } from './definition-apply.js';

/** The backup as a ZIP in the layout of a Power BI project: `<Name>.SemanticModel/<path>`, with a manifest at the top. */
export function backupToZip(pkg) {
  const manifest = backupManifest(pkg);
  const entries = {};
  for (const part of pkg.parts) entries[`${manifest.folder}/${part.path}`] = new Uint8Array(decodePart(part));
  entries['manifest.json'] = strToU8(`${JSON.stringify(manifest, null, 2)}\n`);
  const mtime = new Date(Math.max(Date.parse(pkg.createdAt), Date.parse('1980-01-01T00:00:00Z')));
  return zipSync(entries, { level: 6, mtime });
}

/** Reads a ZIP made by `backupToZip`: the parts, the manifest and the name of the folder. Throws unless every checksum matches the manifest. */
export function readBackupZip(bytes) {
  if (!(bytes instanceof Uint8Array) || !bytes.length || bytes.length > LIMITS.maxZipBytes) throw new ApplyError('The ZIP cannot be used: it is empty or too large.', { code: 'tampered' });
  let total = 0;
  let count = 0;
  let files;
  try {
    files = unzipSync(bytes, {
      filter: (file) => {
        count += 1;
        total += file.originalSize;
        if (count > LIMITS.maxParts + 2 || file.originalSize > LIMITS.maxTotalBytes || total > LIMITS.maxTotalBytes + 1_000_000) throw new ApplyError('The ZIP is too large.', { code: 'too_large' });
        return true;
      },
    });
  } catch (error) {
    if (error instanceof ApplyError) throw new ApplyError('The ZIP cannot be used: it is too large.', { code: 'tampered' });
    throw new ApplyError('The ZIP cannot be used: it is damaged or it is not a ZIP.', { code: 'tampered' });
  }
  const names = Object.keys(files).filter((name) => !name.endsWith('/'));
  const manifestBytes = files['manifest.json'];
  if (!manifestBytes) throw new ApplyError('The ZIP cannot be used: it has no manifest.json, so it was not made by this tool.', { code: 'tampered' });
  let manifest;
  try {
    manifest = JSON.parse(strFromU8(manifestBytes));
  } catch {
    throw new ApplyError('The ZIP cannot be used: its manifest is damaged.', { code: 'tampered' });
  }
  const folder = typeof manifest?.folder === 'string' ? manifest.folder : '';
  if (!/^[^/\\:]+\.SemanticModel$/.test(folder) || folder === '.SemanticModel') throw new ApplyError('The ZIP cannot be used: its manifest names no model folder.', { code: 'tampered' });
  const parts = [];
  for (const name of names) {
    if (name === 'manifest.json') continue;
    if (!name.startsWith(`${folder}/`)) throw new ApplyError('The ZIP cannot be used: it contains files outside the model folder.', { code: 'tampered' });
    const path = name.slice(folder.length + 1);
    if (!isSafePartPath(path)) throw new ApplyError('The ZIP cannot be used: it contains an unsafe file path.', { code: 'tampered' });
    parts.push({ path, payload: Buffer.from(files[name]).toString('base64'), payloadType: 'InlineBase64' });
  }
  const check = verifyPartsAgainstManifest(parts, manifest);
  if (!check.ok) throw tampered(check.problems);
  return { parts, manifest, displayName: manifest.model?.displayName ?? '' };
}

/** @returns {import('./definition-apply.js').Part[]} */
export const zipToParts = (bytes) => readBackupZip(bytes).parts;

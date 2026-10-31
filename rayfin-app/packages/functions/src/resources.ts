import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { RESOURCE_FILES } from './resources.generated.js';

let directory: string | undefined;

/** Writes the embedded checklist and skills to a temp directory once per host process and returns its path. */
export function resourceDir(): string {
  if (directory) return directory;
  const base = mkdtempSync(join(tmpdir(), 'smc-resources-'));
  for (const [name, content] of Object.entries(RESOURCE_FILES)) {
    const target = resolve(base, name);
    if (!target.startsWith(base + sep)) throw new Error('Invalid embedded resource path.');
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, content);
  }
  directory = base;
  return base;
}

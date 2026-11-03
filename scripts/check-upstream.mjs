#!/usr/bin/env node
// Compares the bundled checklist.md with Microsoft's current one:  node scripts/check-upstream.mjs [--file <path>] [--url <url>]
// Exit code 0: identical. 1: different (the ids may shift). 2: the upstream copy could not be read.
// Requires `npm run functions:build` in rayfin-app (the compiled engine).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log('Usage: node scripts/check-upstream.mjs [--file <path>] [--url <url>]');
  process.exit(0);
}
const option = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const upstreamModule = path.join(root, 'rayfin-app', 'packages', 'functions', 'dist', 'core', 'upstream.js');
if (!fs.existsSync(upstreamModule)) {
  console.error('The compiled engine is missing: run `npm run functions:build` in rayfin-app first.');
  process.exit(2);
}
const { UPSTREAM_URL, compareChecklists, renderComparison } = await import(pathToFileURL(upstreamModule).href);
const bundled = fs.readFileSync(path.join(root, 'rayfin-app', 'packages', 'functions', 'resources', 'checklist.md'), 'utf8');

try {
  const file = option('--file');
  const url = option('--url') ?? UPSTREAM_URL;
  let upstream;
  if (file) upstream = fs.readFileSync(file, 'utf8');
  else {
    const response = await fetch(url, { signal: AbortSignal.timeout(30_000) });
    if (!response.ok) throw new Error(`${url} answered HTTP ${response.status}`);
    upstream = await response.text();
  }
  const result = compareChecklists(bundled, upstream);
  console.log(renderComparison(result));
  process.exit(result.identical ? 0 : 1);
} catch (error) {
  console.error(`The upstream checklist could not be compared: ${error.message}`);
  process.exit(2);
}

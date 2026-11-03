#!/usr/bin/env node
// Regenerates docs/task-coverage.md from the checklist and the guidance the agents receive:  node scripts/coverage.mjs [output.md]
// Requires `npm run functions:build` in rayfin-app (the compiled engine).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
if (args.includes('--help')) {
  console.log('Usage: node scripts/coverage.mjs [output.md]');
  process.exit(0);
}
const dist = path.join(root, 'rayfin-app', 'packages', 'functions', 'dist');
if (!fs.existsSync(path.join(dist, 'coverage.js'))) {
  console.error('The compiled engine is missing: run `npm run functions:build` in rayfin-app first.');
  process.exit(1);
}
const load = (name) => import(pathToFileURL(path.join(dist, name)).href);
const { renderCoverage } = await load('coverage.js');
const { checklist } = await load('runs.js');
const { resourceDir } = await load('resources.js');
const out = args[0] ?? path.join(root, 'docs', 'task-coverage.md');
try {
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, renderCoverage(checklist()));
  console.log(`Task coverage written to ${out}`);
} finally {
  fs.rmSync(resourceDir(), { recursive: true, force: true });
}

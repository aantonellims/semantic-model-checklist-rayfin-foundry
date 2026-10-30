import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const app = path.join(root, 'rayfin-app');
const args = process.argv.slice(2);
if (!args.some((arg) => /^--(workspace-id|workspace-uri|capacity-id|workspace)$/.test(arg))) {
  console.error('Usage: npm run deploy -- --workspace-id <workspace-guid>\nOr: npm run deploy -- --capacity-id <capacity-guid>');
  process.exit(1);
}
function node(script, parameters = [], capture = false) {
  const result = spawnSync(process.execPath, [script, ...parameters], {
    cwd: app, encoding: 'utf8', stdio: capture ? ['inherit', 'pipe', 'inherit'] : 'inherit',
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Deployment step failed: ${path.basename(script)} (exit ${result.status}).`);
  return result.stdout ?? '';
}
if (!fs.existsSync(path.join(app, 'node_modules'))) {
  const install = spawnSync('npm', ['ci'], { cwd: app, stdio: 'inherit', shell: process.platform === 'win32' });
  if (install.error) throw install.error;
  if (install.status !== 0) throw new Error('Installing the Rayfin project failed.');
}
const manifest = JSON.parse(fs.readFileSync(path.join(app, 'node_modules', '@microsoft', 'rayfin-cli', 'package.json'), 'utf8'));
const cli = path.join(app, 'node_modules', '@microsoft', 'rayfin-cli', manifest.bin.rayfin);
node(path.join(app, 'scripts', 'sync-hosted-resources.mjs'));
console.log('Deploying the Fabric app, database, and authentication settings...');
const output = node(cli, [
  'up', '--yes', '--json', '--exclude-services', 'functions',
  '--item-name', 'semantic-model-checklist-agent', ...args,
], true);
const start = output.indexOf('{');
if (start < 0) throw new Error('Rayfin did not return structured deployment metadata.');
const receipt = JSON.parse(output.slice(start));
if (receipt.status !== 'success' || !receipt.deployment?.fabricWorkspaceId || !receipt.deployment?.fabricPortalUrl) {
  throw new Error('Rayfin deployment did not return a successful app deployment.');
}
console.log('Preparing and deploying the server-side Copilot runtime...');
node(path.join(app, 'scripts', 'deploy-native-functions.mjs'), [receipt.deployment.fabricWorkspaceId, '--prepare-only']);
node(path.join(app, 'node_modules', 'typescript', 'bin', 'tsc'), ['--build', 'packages/functions', '--force']);
node(path.join(app, 'scripts', 'deploy-native-functions.mjs'), [receipt.deployment.fabricWorkspaceId]);
console.log(`\nFabric deployment complete. Open:\n${receipt.deployment.fabricPortalUrl}`);
console.log('The agent runs in Fabric. No local server or terminal needs to stay open.');

import { cp, mkdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const workspaceId = process.argv[2];
if (!/^[\da-f]{8}(-[\da-f]{4}){3}-[\da-f]{12}$/i.test(workspaceId ?? '')) {
  throw new Error('Pass the explicitly selected Fabric workspace GUID.');
}
const cli = path.join(root, 'node_modules', '@microsoft', 'rayfin-cli');
const cliManifest = JSON.parse(await readFile(path.join(cli, 'package.json'), 'utf8'));
if (cliManifest.version !== '1.36.2') {
  throw new Error('The native-functions deploy adapter requires Rayfin CLI 1.36.2.');
}
const loadCli = (relative) => import(pathToFileURL(path.join(cli, 'dist', relative)).href);
const { packageFolderWithOverrides, countPackageableFiles } = await loadCli('utils/functions-utils.js');
const { generateFunctionsMetadataFiles } = await loadCli('utils/functions-metadata-generator.js');
const { uploadFunctionsDeployPackage } = await loadCli('commands/up/up-functions.js');
const { getActiveDeploymentEnvVars, getRemoteFunctionsDeployUrl } = await loadCli('utils/remote-endpoint-utils.js');
const { ensureAuthenticated } = await loadCli('auth/index.js');
const registry = JSON.parse(await readFile(path.join(root, 'rayfin', '.deployments.json'), 'utf8'));
const deployment = Object.values(registry.deployments).find((d) => d.fabricWorkspaceId === workspaceId);
if (!deployment) throw new Error('Deploy this app to the selected workspace with rayfin up first.');
if (getActiveDeploymentEnvVars()?.fabricWorkspaceId !== workspaceId) {
  throw new Error('The active Rayfin deployment does not match the selected workspace.');
}
const deployUrl = getRemoteFunctionsDeployUrl();
if (!deployUrl) throw new Error('The active function deployment endpoint is unavailable.');
const authoringToken = (await ensureAuthenticated()).token;
const cliBin = path.join(cli, cliManifest.bin.rayfin);
const runCli = (args, input) => {
  const result = spawnSync(process.execPath, [cliBin, '--json', ...args], {
    cwd: root, encoding: 'utf8', input,
    env: { ...process.env, RAYFIN_TOKEN: authoringToken },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Rayfin ${args.slice(0, 2).join(' ')} failed: ${result.stderr}`);
  const jsonStart = result.stdout.indexOf('{');
  if (jsonStart < 0) throw new Error('Rayfin secret command did not return structured output.');
  return JSON.parse(result.stdout.slice(jsonStart));
};
const secrets = runCli(['secret', 'list']);
if (!secrets.secrets.some((entry) => entry.name === 'PROFILE_ENCRYPTION_KEY')) {
  runCli(['secret', 'set', 'PROFILE_ENCRYPTION_KEY', '--stdin'], randomBytes(32).toString('base64'));
  console.log('Created the app-owned profile encryption key; its value is not logged.');
}

const source = path.join(root, 'packages', 'functions');
const stage = path.join(root, '.native-functions');
await mkdir(stage, { recursive: true });
const sourceManifest = JSON.parse(await readFile(path.join(source, 'package.json'), 'utf8'));
const manifest = {
  name: 'checklist-functions-runtime',
  version: '1.0.0',
  private: true,
  type: 'module',
  main: 'dist/function_app.js',
  dependencies: sourceManifest.dependencies,
  optionalDependencies: {
    '@github/copilot-sdk-linux-x64': sourceManifest.dependencies['@github/copilot-sdk'],
    '@github/copilot-linux-x64': sourceManifest.dependencies['@github/copilot'],
  },
};
const manifestText = JSON.stringify(manifest, null, 2);
let installedManifest;
try {
  installedManifest = await readFile(path.join(stage, '.installed-manifest'), 'utf8');
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
await writeFile(path.join(stage, 'package.json'), manifestText);
if (installedManifest !== manifestText) {
  const install = spawnSync('npm', [
    'install', '--os=linux', '--cpu=x64', '--libc=glibc', '--include=optional',
    '--omit=dev', '--ignore-scripts',
    '--no-audit', '--no-fund', '--no-progress',
  ], { cwd: stage, stdio: 'inherit', shell: process.platform === 'win32' });
  if (install.error) throw install.error;
  if (install.status !== 0) throw new Error('Linux runtime dependency installation failed.');
  await writeFile(path.join(stage, '.installed-manifest'), manifestText);
}
const nativeRoot = path.join(stage, 'node_modules', '@github', 'copilot-sdk-linux-x64', 'prebuilds', 'linux-x64');
for (const name of ['copilot-runtime', 'runtime.node']) {
  const nativeFile = await stat(path.join(nativeRoot, name));
  if (!nativeFile.isFile() || nativeFile.size === 0) throw new Error(`Missing Linux native runtime artifact: ${name}`);
}
const cliFile = await stat(path.join(stage, 'node_modules', '@github', 'copilot-linux-x64', 'copilot'));
if (!cliFile.isFile() || cliFile.size === 0) throw new Error('Missing Linux Copilot CLI sign-in executable.');
if (process.argv[3] === '--prepare-only') {
  console.log('Hosted function dependencies and encryption key are ready.');
  process.exit(0);
}
await cp(path.join(source, 'dist'), path.join(stage, 'dist'), { recursive: true });
await cp(path.join(source, 'resources'), path.join(stage, 'resources'), { recursive: true });
const metadata = await generateFunctionsMetadataFiles(source);
await writeFile(path.join(stage, 'deploymetadata.json'), metadata.deployMetadataJson);
await writeFile(path.join(stage, 'runtimemetadata.json'), metadata.runtimeMetadataJson);
await cp(path.join(cli, 'assets', 'functions', 'host.deploy.json'), path.join(stage, 'host.json'));

const options = {
  excludeDirNames: new Set(['.bin']),
  excludeFileNames: new Set(['.installed-manifest']),
  excludeFileSuffixes: ['.js.map', '.d.ts.map'],
};
const stats = countPackageableFiles(stage, options);
console.log(`Packaging native Linux functions: ${stats.fileCount} files, ${stats.totalSizeBytes} bytes.`);
const zip = await packageFolderWithOverrides(stage, {}, options);
try {
  const prepared = {
    zip, deployMetaData: metadata.deployMetadataJson,
    fileCount: stats.fileCount, totalSizeBytes: stats.totalSizeBytes, isBundled: true,
  };
  const accepted = await uploadFunctionsDeployPackage(
    prepared,
    deployUrl,
    deployment.fabricItemId,
    `Bearer ${authoringToken}`,
    { isCompiledZip: true },
  );
  const endpoint = `https://api.fabric.microsoft.com/v1/workspaces/${workspaceId}/userDataFunctions/${accepted.udfArtifactId}/__private/functions/metadata`;
  const deadline = Date.now() + 300_000;
  while (Date.now() < deadline) {
    const response = await fetch(endpoint, { headers: { Authorization: `Bearer ${authoringToken}` } });
    if (!response.ok) throw new Error(`Function deployment status request failed: HTTP ${response.status}`);
    const status = await response.json();
    if (status.deploy?.status === 'Complete') {
      const probe = status.functions?.find((entry) => entry.name === 'checkCopilotRuntime');
      if (!probe?.udfPublicInvokeUri) throw new Error('The deployment has no Copilot readiness function.');
      const probeUrl = new URL(probe.udfPublicInvokeUri);
      if (probeUrl.protocol !== 'https:' || !probeUrl.hostname.endsWith('.userdatafunctions.fabric.microsoft.com')) {
        throw new Error('Fabric returned an unexpected function readiness endpoint.');
      }
      const check = await fetch(probeUrl, {
        method: 'POST',
        headers: { Authorization: `Bearer ${authoringToken}`, 'Content-Type': 'application/json' },
        body: '{}', signal: AbortSignal.timeout(90_000),
      });
      if (!check.ok) throw new Error(`The deployed Copilot readiness function failed: HTTP ${check.status}`);
      const envelope = await check.json();
      const readiness = typeof envelope.output === 'string' ? JSON.parse(envelope.output) : null;
      if (envelope.status !== 'Succeeded' || readiness?.runtimeStarted !== true || readiness?.cliLoginAvailable !== true) {
        throw new Error(`The deployed Copilot runtime did not start: ${readiness?.reason ?? 'invalid readiness response'}`);
      }
      console.log('Native functions deployed:', accepted.udfArtifactId);
      console.log('Verified Copilot runtime startup and CLI device-login availability inside Fabric.');
      break;
    }
    if (status.deploy?.status === 'Fail') throw new Error(`Native functions deployment failed: ${status.deploy.errorCode}`);
    await new Promise((resolve) => setTimeout(resolve, 3000));
    if (Date.now() >= deadline) throw new Error('Native functions deployment did not finish within five minutes.');
  }
} finally {
  zip.cleanup();
}

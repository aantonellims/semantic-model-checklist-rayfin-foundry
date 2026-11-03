import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// Whether this module is the script that Node was started with. Node resolves symbolic links in import.meta.url but not in process.argv[1], so comparing
// the two as written is false in a folder that is (or is below) a link, such as the temporary folder of macOS, and the script would silently do nothing
// and exit 0. They are compared by their real paths.
export function isMain(moduleUrl, entry = process.argv[1]) {
  if (!entry) return false;
  const own = fileURLToPath(moduleUrl);
  try {
    return fs.realpathSync.native(entry) === fs.realpathSync.native(own);
  } catch {
    return path.resolve(entry) === own;
  }
}

// Parentheses must be quoted too: az.cmd expands %* inside an IF (...) block, where an unquoted ")" ends the block early.
const quote = (value) => (/[\s"&|<>^()]/.test(value) ? `"${value.replace(/"/g, '\\"')}"` : value);

export function exec(command, args, { cwd = root, input, env, capture = true, allowFailure = false } = {}) {
  const windows = process.platform === 'win32';
  // On Windows the line goes through cmd.exe, so the command itself needs quoting too: the default Node.js folder, "C:\Program Files\nodejs", has a space.
  const result = spawnSync(windows ? [command, ...args].map(quote).join(' ') : command, windows ? [] : args, {
    cwd, input, env: { ...process.env, ...env }, encoding: 'utf8', shell: windows,
    stdio: [input === undefined ? 'inherit' : 'pipe', capture ? 'pipe' : 'inherit', capture ? 'pipe' : 'inherit'],
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.error) throw result.error;
  if (result.status !== 0 && !allowFailure) {
    throw new Error(`${command} ${args.slice(0, 3).join(' ')} failed (exit ${result.status}).\n${(result.stderr || '').replace(/\r/g, '').split('\n').filter((l) => l && !/^WARNING/.test(l)).slice(-12).join('\n')}`);
  }
  return result;
}

export const az = (args, options) => exec('az', args, options);
export const azJson = (args, options) => JSON.parse(az([...args, '-o', 'json'], options).stdout || 'null');
export const azTsv = (args, options) => az([...args, '-o', 'tsv'], options).stdout.trim();
export const log = (message) => console.log(message);
export const step = (message) => log(`\n==> ${message}`);
// OData string literal for $filter expressions (single quotes are doubled).
export const odataString = (value) => `'${String(value).replace(/'/g, "''")}'`;
export const sleep = async (ms) => { await new Promise((resolve) => setTimeout(resolve, ms)); };
const blockingSleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// A token request can fail for a moment (another az process holding the token cache, a network blip); a few attempts hide that.
export function azureToken(resource, { attempts = 3, wait = blockingSleep, read = azTsv } = {}) {
  for (let attempt = 1; ; attempt++) {
    try {
      return read(['account', 'get-access-token', '--resource', resource, '--query', 'accessToken']);
    } catch (error) {
      if (attempt >= attempts) throw error;
      wait(2000 * attempt);
    }
  }
}
export const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------- Fabric REST ----------
// Reads and deletes are repeated when the network drops or Fabric asks to wait (429, 503, 504); a request that creates something is not,
// because it may have succeeded: the deployment finds what it created by name when it is run again.
const REPEATABLE = new Set(['GET', 'HEAD', 'DELETE']);
export async function fabric(method, route, body, { token = azureToken('https://api.fabric.microsoft.com'), attempts = 3, wait = sleep, timeoutMs = 60_000 } = {}) {
  for (let attempt = 1; ; attempt++) {
    const repeat = REPEATABLE.has(method) && attempt < attempts;
    let response;
    try {
      response = await fetch(`https://api.fabric.microsoft.com/v1${route}`, {
        method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      if (repeat) { await wait(2000 * attempt); continue; }
      throw new Error(`Fabric ${method} ${route} got no answer (${error?.cause?.code ?? error?.cause?.message ?? error?.message}).`);
    }
    if (repeat && [429, 503, 504].includes(response.status)) {
      await wait(Math.min(30, Number(response.headers.get('retry-after')) || 2 * attempt) * 1000);
      continue;
    }
    const text = await response.text();
    let json; try { json = JSON.parse(text); } catch { json = text; }
    return { status: response.status, json };
  }
}

// ---------- state (git-ignored) ----------
export function statePaths(environment) {
  const dir = path.join(root, 'infra', '.deployment', environment);
  return { dir, file: path.join(dir, 'state.json') };
}
export function loadState(environment) {
  const { file } = statePaths(environment);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
}
export function saveState(environment, state) {
  const { dir, file } = statePaths(environment);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, JSON.stringify(state, null, 2), { mode: 0o600 });
}
// Environments that have recorded state here, so a mistyped --environment can say which ones exist.
export function recordedEnvironments() {
  const base = path.dirname(statePaths('x').dir);
  if (!fs.existsSync(base)) return [];
  return fs.readdirSync(base, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(base, entry.name, 'state.json')))
    .map((entry) => entry.name).sort();
}

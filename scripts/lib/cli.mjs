import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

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
export const azureToken = (resource) => azTsv(['account', 'get-access-token', '--resource', resource, '--query', 'accessToken']);
export const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// ---------- Fabric REST ----------
export async function fabric(method, route, body, { token = azureToken('https://api.fabric.microsoft.com'), signal = AbortSignal.timeout(60_000) } = {}) {
  const response = await fetch(`https://api.fabric.microsoft.com/v1${route}`, {
    method, headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined, signal,
  });
  const text = await response.text();
  let json; try { json = JSON.parse(text); } catch { json = text; }
  return { status: response.status, json };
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

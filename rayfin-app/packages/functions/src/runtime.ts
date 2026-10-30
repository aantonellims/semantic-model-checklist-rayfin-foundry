import { CopilotClient, RuntimeConnection } from '@github/copilot-sdk';
import { chmod, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { unzipSync, zipSync } from 'fflate';
import { UserThrownError } from '@microsoft/fabric-user-data-functions';
import { openProfile, readArtifact, readSession, type StoreContext } from './store.js';

const require = createRequire(import.meta.url);
const cached = new Map<'sdk' | 'cli', Promise<string>>();

export function runtimeExecutable(kind: 'sdk' | 'cli'): Promise<string> {
  const previous = cached.get(kind);
  if (previous) return previous;
  const pending = (async () => {
    const platform = `${process.platform}-${process.arch}`;
    const entry = kind === 'sdk'
      ? require.resolve(`@github/copilot-sdk-${platform}/package.json`)
      : require.resolve(`@github/copilot-${platform}`);
    const source = dirname(entry);
    const destination = await mkdtemp(join(tmpdir(), `checklist-${kind}-runtime-`));
    try {
      await cp(source, destination, { recursive: true });
      const executable = kind === 'sdk'
        ? join(destination, 'prebuilds', platform, process.platform === 'win32' ? 'copilot-runtime.exe' : 'copilot-runtime')
        : join(destination, basename(entry));
      await chmod(executable, 0o700);
      return executable;
    } catch (error) {
      await rm(destination, { recursive: true, force: true });
      throw error;
    }
  })();
  cached.set(kind, pending);
  void pending.catch(() => cached.delete(kind));
  return pending;
}

export function clientForProfile(home: string, executable: string): CopilotClient {
  const env = profileEnvironment(home);
  return new CopilotClient({
    mode: 'empty', baseDirectory: home, workingDirectory: home,
    useLoggedInUser: true, env,
    connection: RuntimeConnection.forStdio({ path: executable }),
  });
}

export function profileEnvironment(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { HOME: home, USERPROFILE: home, COPILOT_HOME: home, CI: 'true' };
  for (const name of [
    'PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'TMPDIR', 'LD_LIBRARY_PATH',
    'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'HTTP_PROXY', 'HTTPS_PROXY', 'NO_PROXY',
  ]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  return env;
}

export async function packProfile(home: string): Promise<Uint8Array> {
  const files: Record<string, Uint8Array> = {};
  let total = 0;
  const visit = async (directory: string) => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if (['logs', 'log', 'session-state', 'telemetry', '.cache'].includes(entry.name) || entry.name.endsWith('.log') || entry.name.endsWith('.lock')) continue;
      const full = join(directory, entry.name);
      if (entry.isSymbolicLink()) throw new Error('Unexpected link in the isolated sign-in profile.');
      if (entry.isDirectory()) await visit(full);
      else if (entry.isFile()) {
        const bytes = await readFile(full);
        total += bytes.length;
        if (total > 2_000_000) throw new Error('GitHub sign-in profile exceeds the application size limit.');
        files[relative(home, full).split(sep).join('/')] = bytes;
      }
    }
  };
  await visit(home);
  if (!Object.keys(files).length) throw new Error('GitHub sign-in produced no reusable profile.');
  return zipSync(files);
}

export async function restoreProfile(home: string, bytes: Uint8Array): Promise<void> {
  let total = 0;
  for (const [name, content] of Object.entries(unzipSync(bytes))) {
    const full = resolve(home, name);
    if (!full.startsWith(`${resolve(home)}${sep}`) || name.includes('\\') || name.startsWith('/')) {
      throw new Error('Invalid stored sign-in profile path.');
    }
    total += content.length;
    if (total > 2_000_000) throw new Error('Stored sign-in profile exceeds the application size limit.');
    await mkdir(dirname(full), { recursive: true, mode: 0o700 });
    await writeFile(full, content, { mode: 0o600 });
  }
}

export async function withCopilot<T>(ctx: StoreContext, sessionId: string, action: (client: CopilotClient) => Promise<T>): Promise<T> {
  const session = await readSession(ctx, sessionId);
  if (!session || session.status !== 'authenticated' || Date.now() - new Date(session.updatedAt).getTime() > 8 * 60 * 60 * 1000) {
    throw new UserThrownError('Sign in with GitHub before running checks. Hosted sign-ins expire after eight hours.');
  }
  const home = await mkdtemp(join(tmpdir(), 'checklist-user-'));
  let client: CopilotClient | undefined;
  try {
    const encrypted = await readArtifact(ctx, sessionId, 'github-profile');
    await restoreProfile(home, openProfile(ctx, sessionId, encrypted));
    client = clientForProfile(home, await runtimeExecutable('sdk'));
    return await action(client);
  } finally {
    await client?.stop();
    await rm(home, { recursive: true, force: true });
  }
}

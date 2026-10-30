import { randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { UserThrownError } from '@microsoft/fabric-user-data-functions';
import { clientForProfile, packProfile, profileEnvironment, runtimeExecutable, withCopilot } from './runtime.js';
import { ownerId, readSession, sealProfile, writeArtifact, type StoreContext } from './store.js';

export async function beginGithubSignIn(ctx: StoreContext): Promise<string> {
  const id = randomUUID();
  try {
    await ctx.getDataClient().AgentSession.create({
      id, owner_id: ownerId(ctx), status: 'created', userCode: '',
      verificationUri: '', login: '', message: '', updatedAt: new Date(),
    });
  } catch (error) {
    let detail = error instanceof Error ? error.message : 'Unknown app-data error';
    if (ctx.accessToken) detail = detail.split(ctx.accessToken).join('[redacted]');
    detail = detail
      .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
      .replace(/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]+/g, '[redacted]')
      .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '[redacted]')
      .slice(0, 1200);
    console.error(`GitHub sign-in session insert failed (${id}): ${detail}`);
    throw new UserThrownError(`The app could not save the sign-in session: ${detail}`, {
      stage: 'create-session', diagnosticId: id,
    });
  }
  return id;
}

export async function githubSignInStatus(ctx: StoreContext, id: string): Promise<string> {
  const session = await readSession(ctx, id);
  if (!session) throw new UserThrownError('This sign-in session is not available to the signed-in user.');
  return JSON.stringify({
    id: session.id, status: session.status, userCode: session.userCode,
    verificationUri: session.verificationUri, login: session.login, message: session.message,
  });
}

export async function completeGithubSignIn(ctx: StoreContext, id: string): Promise<string> {
  const data = ctx.getDataClient();
  const session = await readSession(ctx, id);
  if (!session || session.status !== 'created') throw new UserThrownError('This sign-in is unavailable or has already started.');
  await data.AgentSession.update({ id }, { status: 'starting', updatedAt: new Date() });
  const home = await mkdtemp(join(tmpdir(), 'checklist-login-'));
  const profile = join(home, 'profile');
  await mkdir(profile, { mode: 0o700 });
  let stage = 'GitHub authorization';
  try {
    const executable = await runtimeExecutable('cli');
    const env = profileEnvironment(profile);
    let updateCode: Promise<unknown> = Promise.resolve();
    let expired = false;
    await new Promise<void>((resolve, reject) => {
      const child = spawn(executable, ['login', '--device-code'], {
        cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'],
      });
      let output = '';
      let published = false;
      const timeout = setTimeout(() => {
        expired = true;
        child.kill();
      }, 180_000);
      const consume = (chunk: Buffer) => {
        output = (output + chunk.toString('utf8')).slice(-16000);
        const code = /visit\s+(https:\/\/github\.com\/login\/device)\s+and enter code\s+([A-Z0-9-]+)/i.exec(output);
        if (code && !published) {
          published = true;
          updateCode = data.AgentSession.update({ id }, {
            status: 'pending', verificationUri: code[1], userCode: code[2],
            message: 'Complete GitHub authorization within three minutes.', updatedAt: new Date(),
          });
          void updateCode.catch((error: unknown) => { child.kill(); reject(error); });
        }
      };
      child.stdout.on('data', consume);
      child.stderr.on('data', consume);
      child.once('error', (error) => { clearTimeout(timeout); reject(error); });
      child.once('close', (code) => {
        clearTimeout(timeout);
        if (code === 0) resolve();
        else reject(new Error(expired ? 'GitHub authorization timed out. Start sign-in again.' : 'GitHub authorization did not complete. Start sign-in again.'));
      });
    });
    await updateCode;
    stage = 'Copilot subscription validation';
    const client = clientForProfile(profile, await runtimeExecutable('sdk'));
    let login = '';
    try {
      await client.start();
      const auth = await client.getAuthStatus();
      if (!auth.isAuthenticated) throw new Error('GitHub sign-in did not create a reusable Copilot profile.');
      await client.listModels();
      login = auth.login ?? '';
    } finally {
      await client.stop();
    }
    stage = 'encrypted profile persistence';
    await writeArtifact(ctx, id, 'github-profile', sealProfile(ctx, id, await packProfile(profile)));
    await data.AgentSession.update({ id }, { status: 'authenticated', login, userCode: '', message: '', updatedAt: new Date() });
    return await githubSignInStatus(ctx, id);
  } catch (error) {
    console.error(`Hosted sign-in failed during ${stage}.`, error instanceof Error ? error.name : 'UnknownError');
    const failure = stage === 'encrypted profile persistence'
      ? 'GitHub authorization succeeded, but the app could not save the encrypted profile. Check the app encryption key and data service.'
      : stage === 'Copilot subscription validation'
        ? 'GitHub authorization finished, but Copilot could not use this profile. Check the account subscription and retry.'
        : 'GitHub authorization failed or expired. Start sign-in again and complete the code promptly.';
    await data.AgentSession.update({ id }, {
      status: 'error', userCode: '', updatedAt: new Date(),
      message: failure,
    });
    throw new UserThrownError(failure);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

export async function copilotModels(ctx: StoreContext, sessionId: string): Promise<string> {
  return withCopilot(ctx, sessionId, async (client) => {
    await client.start();
    const models = await client.listModels();
    return JSON.stringify(models.map((model) => ({ id: model.id, name: model.name ?? model.id })));
  });
}

export async function signOutGithub(ctx: StoreContext, sessionId: string): Promise<void> {
  const data = ctx.getDataClient();
  const session = await data.AgentSession.findById(sessionId);
  if (!session) throw new Error('This sign-in session is not available.');
  await data.AgentSession.update({ id: sessionId }, { status: 'signed-out', userCode: '', login: '', updatedAt: new Date() });
  const chunks = await data.AgentArtifact.select(['id'])
    .where({ referenceId: { eq: sessionId }, name: { eq: 'github-profile' } }).first(3000).execute();
  for (const chunk of chunks) await data.AgentArtifact.delete({ id: chunk.id });
}

import { AudienceType, UserDataFunctions, type RayfinContext } from '@microsoft/fabric-user-data-functions';
import type { UniversalAppSchema } from '@rayfin-app/shared';
import type { CopilotClient } from '@github/copilot-sdk';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { profileEnvironment, runtimeExecutable } from './runtime.js';
import { beginGithubSignIn, completeGithubSignIn, copilotModels, githubSignInStatus, signOutGithub } from './auth.js';
import {
  hostedState, itemDetails, prepareReview, previewReviewFix, reviewReport, reviewState,
  runReviewItems, summarizeReview,
} from './review.js';

const udf = new UserDataFunctions();

udf.func('getHostedState', async (ctx: RayfinContext<UniversalAppSchema>): Promise<string> => hostedState(ctx), []);
udf.func('beginGithubSignIn', async (ctx: RayfinContext<UniversalAppSchema>): Promise<string> => beginGithubSignIn(ctx), []);
udf.func('completeGithubSignIn', async (sessionId: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => completeGithubSignIn(ctx, sessionId), []);
udf.func('githubSignInStatus', async (sessionId: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => githubSignInStatus(ctx, sessionId), []);
udf.func('copilotModels', async (sessionId: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => copilotModels(ctx, sessionId), []);
udf.func('signOutGithub', async (sessionId: string, ctx: RayfinContext<UniversalAppSchema>): Promise<void> => signOutGithub(ctx, sessionId), []);
udf.func('prepareReview', async (
  modelUrl: string, dataAgentUrl: string, copilotModel: string,
  ctx: RayfinContext<UniversalAppSchema, AudienceType.Fabric>,
): Promise<string> => prepareReview(ctx, modelUrl, dataAgentUrl, copilotModel), []);
udf.func('reviewState', async (runId: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => reviewState(ctx, runId), []);
udf.func('runReviewItems', async (
  runId: string, sessionId: string, itemIds: string[],
  ctx: RayfinContext<UniversalAppSchema, AudienceType.Fabric>,
): Promise<string> => runReviewItems(ctx, runId, sessionId, itemIds), []);
udf.func('itemDetails', async (runId: string, itemId: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => itemDetails(ctx, runId, itemId), []);
udf.func('summarizeReview', async (
  runId: string, sessionId: string, ctx: RayfinContext<UniversalAppSchema, AudienceType.Fabric>,
): Promise<string> => summarizeReview(ctx, runId, sessionId), []);
udf.func('reviewReport', async (runId: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => reviewReport(ctx, runId), []);
udf.func('previewReviewFix', async (
  runId: string, sessionId: string, itemId: string,
  ctx: RayfinContext<UniversalAppSchema, AudienceType.Fabric>,
): Promise<string> => previewReviewFix(ctx, runId, sessionId, itemId), []);

udf.func('serverHealth', (): string => JSON.stringify({
  node: typeof process === 'undefined' ? 'not-node' : process.version,
  platform: typeof process === 'undefined' ? 'unknown' : process.platform,
  architecture: typeof process === 'undefined' ? 'unknown' : process.arch,
}), []);

udf.func('checkServerProcess', async (): Promise<string> => {
  try {
    const name = 'node:child_process';
    const childProcess: typeof import('node:child_process') = await import(name);
    const output = await new Promise<string>((resolve, reject) => {
      childProcess.execFile(
        process.execPath,
        ['-e', 'process.stdout.write("server-child-ok")'],
        { timeout: 5000, env: {} },
        (error: Error | null, stdout: string) => error ? reject(error) : resolve(stdout),
      );
    });
    return JSON.stringify({ childProcessAvailable: true, output });
  } catch (error) {
    return JSON.stringify({
      childProcessAvailable: false,
      error: error instanceof Error ? error.message : 'Unknown process error',
    });
  }
}, []);

udf.func('checkCopilotRuntime', async (): Promise<string> => {
  const home = await mkdtemp(join(tmpdir(), 'copilot-probe-'));
  let client: CopilotClient | undefined;
  let stage = 'import';
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const { CopilotClient, RuntimeConnection } = await import('@github/copilot-sdk');
    stage = 'prepare-writable-runtime';
    const executable = await runtimeExecutable('sdk');
    client = new CopilotClient({
      mode: 'empty',
      useLoggedInUser: false,
      baseDirectory: join(home, 'profile'),
      env: profileEnvironment(home),
      connection: RuntimeConnection.forStdio({ path: executable }),
    });
    stage = 'start';
    await Promise.race([
      client.start(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('RUNTIME_START_TIMEOUT')), 30_000);
      }),
    ]);
    const auth = await client.getAuthStatus();
    stage = 'check-cli-login';
    const help = await promisify(execFile)(
      await runtimeExecutable('cli'), ['login', '--help'],
      { timeout: 20_000, env: profileEnvironment(home) },
    );
    if (!`${help.stdout}${help.stderr}`.includes('--device-code')) throw new Error('CLI_DEVICE_LOGIN_UNAVAILABLE');
    return JSON.stringify({
      platform: process.platform,
      architecture: process.arch,
      node: process.version,
      runtimeStarted: true,
      authenticated: auth.isAuthenticated,
      cliLoginAvailable: true,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    const reason = /cannot find|could not find|not found|ENOENT|missing/i.test(message)
      ? 'RUNTIME_FILES_MISSING'
      : /permission|EACCES|EPERM/i.test(message)
        ? 'EXECUTION_DENIED'
        : /TIMEOUT|timed out/i.test(message)
          ? 'RUNTIME_START_TIMEOUT'
          : 'RUNTIME_START_FAILED';
    console.error(`Copilot runtime probe failed: ${stage}/${reason}`);
    return JSON.stringify({
      runtimeStarted: false,
      stage,
      reason,
      errorType: error instanceof Error ? error.name : 'UnknownError',
      diagnostic: message.slice(0, 600),
    });
  } finally {
    if (timer) clearTimeout(timer);
    await client?.stop();
    await rm(home, { recursive: true, force: true });
  }
}, []);

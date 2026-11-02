import { UserDataFunctions, UserThrownError, type RayfinContext } from '@microsoft/fabric-user-data-functions';
import type { UniversalAppSchema } from '@rayfin-app/shared';
import { publicError } from './errors.js';
import { dataAgentChoices, semanticModelChoices, workspaceChoices } from './pickers.js';
import {
  foundryStatus, hostedState, itemDetails, prepareReview, previewReviewFix, reviewReport, reviewState,
  runReviewItems, saveReviewFindings, summarizeReview,
} from './review.js';
import { applyCopilotApproval, approvalState, setItemSignoff } from './remediation.js';

const udf = new UserDataFunctions();

// The runtime masks unexpected errors as InternalError; surface a bounded message to the app instead.
async function guard(work: () => Promise<string>): Promise<string> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof UserThrownError) throw error;
    const message = publicError(error);
    console.error(`Checklist operation failed: ${error instanceof Error ? error.name : 'UnknownError'}`);
    throw new UserThrownError(message);
  }
}

udf.func('getHostedState', async (ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => hostedState(ctx)), []);
udf.func('foundryStatus', async (ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => foundryStatus(ctx)), []);
udf.func('listWorkspaces', async (userToken: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => workspaceChoices(ctx, userToken)), []);
udf.func('listSemanticModels', async (workspaceId: string, userToken: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => semanticModelChoices(ctx, workspaceId, userToken)), []);
udf.func('listDataAgents', async (workspaceId: string, userToken: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => dataAgentChoices(ctx, workspaceId, userToken)), []);
udf.func('prepareReview', async (modelUrl: string, dataAgentUrl: string, userToken: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => prepareReview(ctx, modelUrl, dataAgentUrl, userToken)), []);
udf.func('reviewState', async (runId: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => reviewState(ctx, runId)), []);
udf.func('runReviewItems', async (runId: string, itemIds: string[], userToken: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => runReviewItems(ctx, runId, itemIds, userToken)), []);
udf.func('saveReviewFindings', async (runId: string, payload: string, seal: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => saveReviewFindings(ctx, runId, payload, seal)), []);
udf.func('itemDetails', async (runId: string, itemId: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => itemDetails(ctx, runId, itemId)), []);
udf.func('summarizeReview', async (runId: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => summarizeReview(ctx, runId)), []);
udf.func('reviewReport', async (runId: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => reviewReport(ctx, runId)), []);
udf.func('previewReviewFix', async (runId: string, itemId: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => previewReviewFix(ctx, runId, itemId)), []);
udf.func('setItemSignoff', async (runId: string, itemId: string, done: boolean, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => setItemSignoff(ctx, runId, itemId, done)), []);
udf.func('approvalState', async (runId: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => approvalState(ctx, runId)), []);
udf.func('applyCopilotApproval', async (runId: string, setting: string, method: string, userToken: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => applyCopilotApproval(ctx, runId, setting, method, userToken)), []);

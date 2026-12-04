import { UserDataFunctions, UserThrownError, type RayfinContext } from '@microsoft/fabric-user-data-functions';
import type { UniversalAppSchema } from '@rayfin-app/shared';
import { publicError } from './errors.js';
import { dataAgentChoices, semanticModelChoices, workspaceChoices } from './pickers.js';
import { capacityCheck } from './capacity.js';
import {
  foundryStatus, hostedState, itemDetails, prepareReview, previewReviewFix, reviewReport, reviewState,
  runReviewItems, saveReviewFindings, setReviewScope, summarizeReview,
} from './review.js';
import { applyCopilotApproval, approvalState, setItemDecision, setItemSignoff } from './remediation.js';
import {
  evalAcknowledge, evalDelete, evalExport, evalFinishRun, evalGenerate, evalRunQuestion, evalSaveQuestions, evalStartRun, evalState, evalSuggestContext,
} from './eval.js';
import {
  improveAdvance, improveApply, improveBackup, improveBackupZip, improveDiscard, improveExport, improvePropose, improveReload, improveReports, improveRestore,
  improveSaveContext, improveState,
} from './improve.js';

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
udf.func('capacityCheck', async (modelUrl: string, userToken: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => capacityCheck(ctx, modelUrl, userToken)), []);
udf.func('listWorkspaces', async (userToken: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => workspaceChoices(ctx, userToken)), []);
udf.func('listSemanticModels', async (workspaceId: string, userToken: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => semanticModelChoices(ctx, workspaceId, userToken)), []);
udf.func('listDataAgents', async (workspaceId: string, userToken: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => dataAgentChoices(ctx, workspaceId, userToken)), []);
udf.func('prepareReview', async (modelUrl: string, dataAgentUrl: string, userToken: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => prepareReview(ctx, modelUrl, dataAgentUrl, userToken)), []);
udf.func('reviewState', async (runId: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => reviewState(ctx, runId)), []);
udf.func('setReviewScope', async (runId: string, scope: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => setReviewScope(ctx, runId, scope)), []);
udf.func('runReviewItems', async (runId: string, itemIds: string[], userToken: string, session: number, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => runReviewItems(ctx, runId, itemIds, userToken, { session })), []);
udf.func('saveReviewFindings', async (runId: string, payload: string, seal: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => saveReviewFindings(ctx, runId, payload, seal)), []);
udf.func('itemDetails', async (runId: string, itemId: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => itemDetails(ctx, runId, itemId)), []);
udf.func('summarizeReview', async (runId: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => summarizeReview(ctx, runId)), []);
udf.func('reviewReport', async (runId: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => reviewReport(ctx, runId)), []);
udf.func('previewReviewFix', async (runId: string, itemId: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => previewReviewFix(ctx, runId, itemId)), []);
udf.func('setItemSignoff', async (runId: string, itemId: string, done: boolean, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => setItemSignoff(ctx, runId, itemId, done)), []);
udf.func('setItemDecision', async (runId: string, itemId: string, decision: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => setItemDecision(ctx, runId, itemId, decision)), []);
udf.func('approvalState', async (runId: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => approvalState(ctx, runId)), []);
udf.func('applyCopilotApproval', async (runId: string, setting: string, method: string, userToken: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => applyCopilotApproval(ctx, runId, setting, method, userToken)), []);

udf.func('evalState', async (runId: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => evalState(ctx, runId)), []);
udf.func('evalSuggestContext', async (runId: string, userToken: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => evalSuggestContext(ctx, runId, userToken)), []);
udf.func('evalGenerate', async (runId: string, batch: number, businessContext: string, userToken: string, settings: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => evalGenerate(ctx, runId, batch, businessContext, userToken, settings)), []);
udf.func('evalSaveQuestions', async (runId: string, questions: string, userToken: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => evalSaveQuestions(ctx, runId, questions, userToken)), []);
udf.func('evalStartRun', async (runId: string, userToken: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => evalStartRun(ctx, runId, userToken)), []);
udf.func('evalRunQuestion', async (runId: string, evalRunId: string, questionId: string, userToken: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => evalRunQuestion(ctx, runId, evalRunId, questionId, userToken)), []);
udf.func('evalFinishRun', async (runId: string, evalRunId: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => evalFinishRun(ctx, runId, evalRunId)), []);
udf.func('evalAcknowledge', async (runId: string, evalRunId: string, userToken: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => evalAcknowledge(ctx, runId, evalRunId, userToken)), []);
udf.func('evalExport', async (runId: string, evalRunId: string, format: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => evalExport(ctx, runId, evalRunId, format)), []);
udf.func('evalDelete', async (runId: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => evalDelete(ctx, runId)), []);

udf.func('improveState', async (runId: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => improveState(ctx, runId)), []);
udf.func('improveSaveContext', async (runId: string, contextJson: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => improveSaveContext(ctx, runId, contextJson)), []);
udf.func('improvePropose', async (runId: string, itemId: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => improvePropose(ctx, runId, itemId)), []);
udf.func('improveDiscard', async (runId: string, proposalId: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => improveDiscard(ctx, runId, proposalId)), []);
udf.func('improveExport', async (runId: string, proposalIds: string[], userToken: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => improveExport(ctx, runId, proposalIds, userToken)), []);
udf.func('improveBackup', async (runId: string, userToken: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => improveBackup(ctx, runId, userToken)), []);
udf.func('improveBackupZip', async (runId: string, backupId: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => improveBackupZip(ctx, runId, backupId)), []);
udf.func('improveApply', async (runId: string, proposalIds: string[], confirm: string, userToken: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => improveApply(ctx, runId, proposalIds, confirm, userToken)), []);
udf.func('improveAdvance', async (runId: string, operationId: string, userToken: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => improveAdvance(ctx, runId, operationId, userToken)), []);
udf.func('improveRestore', async (runId: string, backupId: string, confirm: string, userToken: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => improveRestore(ctx, runId, backupId, confirm, userToken)), []);
udf.func('improveReload', async (runId: string, userToken: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => improveReload(ctx, runId, userToken)), []);
udf.func('improveReports', async (runId: string, userToken: string, ctx: RayfinContext<UniversalAppSchema>): Promise<string> => guard(() => improveReports(ctx, runId, userToken)), []);

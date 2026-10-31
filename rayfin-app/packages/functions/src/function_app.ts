import { AudienceType, UserDataFunctions, type RayfinContext } from '@microsoft/fabric-user-data-functions';
import type { UniversalAppSchema } from '@rayfin-app/shared';
import {
  foundryStatus, hostedState, itemDetails, prepareReview, previewReviewFix, reviewReport, reviewState,
  runReviewItems, summarizeReview,
} from './review.js';

const udf = new UserDataFunctions();
type App = RayfinContext<UniversalAppSchema>;
type FabricApp = RayfinContext<UniversalAppSchema, AudienceType.Fabric>;

udf.func('getHostedState', async (ctx: App): Promise<string> => hostedState(ctx), []);
udf.func('foundryStatus', async (ctx: App): Promise<string> => foundryStatus(ctx), []);
udf.func('prepareReview', async (modelUrl: string, dataAgentUrl: string, ctx: FabricApp): Promise<string> => prepareReview(ctx, modelUrl, dataAgentUrl), []);
udf.func('reviewState', async (runId: string, ctx: App): Promise<string> => reviewState(ctx, runId), []);
udf.func('runReviewItems', async (runId: string, itemIds: string[], ctx: FabricApp): Promise<string> => runReviewItems(ctx, runId, itemIds), []);
udf.func('itemDetails', async (runId: string, itemId: string, ctx: App): Promise<string> => itemDetails(ctx, runId, itemId), []);
udf.func('summarizeReview', async (runId: string, ctx: FabricApp): Promise<string> => summarizeReview(ctx, runId), []);
udf.func('reviewReport', async (runId: string, ctx: App): Promise<string> => reviewReport(ctx, runId), []);
udf.func('previewReviewFix', async (runId: string, itemId: string, ctx: FabricApp): Promise<string> => previewReviewFix(ctx, runId, itemId), []);

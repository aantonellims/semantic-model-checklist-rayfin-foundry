import { listDataAgents, listSemanticModels, listWorkspaces } from './fabricItems.js';
import type { StoreContext } from './store.js';
import { requiredUserAuth, validateUserToken } from './userAuth.js';

function authorized(ctx: StoreContext, userToken: string): string {
  validateUserToken(userToken, requiredUserAuth(ctx));
  return userToken;
}

/** Workspaces the signed-in user can see; Fabric applies that user's own permissions to the listing. */
export async function workspaceChoices(ctx: StoreContext, userToken: string): Promise<string> {
  return JSON.stringify(await listWorkspaces(authorized(ctx, userToken)));
}

export async function semanticModelChoices(ctx: StoreContext, workspaceId: string, userToken: string): Promise<string> {
  return JSON.stringify(await listSemanticModels(authorized(ctx, userToken), workspaceId));
}

export async function dataAgentChoices(ctx: StoreContext, workspaceId: string, userToken: string): Promise<string> {
  return JSON.stringify(await listDataAgents(authorized(ctx, userToken), workspaceId));
}

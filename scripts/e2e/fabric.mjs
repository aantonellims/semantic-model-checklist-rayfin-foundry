// The truth about a model, asked of Fabric directly with the Azure CLI's token and the app's own definition code, so that what the pages say can be compared with what the model is.
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { azureToken, root } from '../lib/cli.mjs';

const FABRIC = 'https://api.fabric.microsoft.com';
const core = (name) => import(pathToFileURL(path.join(root, 'rayfin-app', 'packages', 'functions', 'src', 'core', name)).href);

async function fabricGet(route) {
  const items = [];
  let next = `${FABRIC}/v1/${route}`;
  while (next) {
    const response = await fetch(next, { headers: { Authorization: `Bearer ${azureToken(FABRIC)}` }, signal: AbortSignal.timeout(60_000) });
    if (!response.ok) throw new Error(`Fabric answered HTTP ${response.status} for ${route}.`);
    const body = await response.json();
    items.push(...(body.value ?? []));
    next = body.continuationUri ?? undefined;
  }
  return items;
}

/** The workspace and model ids behind two names (an exact match, and one only). */
export async function resolveModel(workspaceName, modelName) {
  const workspaces = (await fabricGet('workspaces')).filter((entry) => entry.displayName === workspaceName);
  if (workspaces.length !== 1) throw new Error(`${workspaces.length} workspaces are named "${workspaceName}"; the journey needs exactly one.`);
  const models = (await fabricGet(`workspaces/${workspaces[0].id}/semanticModels`)).filter((entry) => entry.displayName === modelName);
  if (models.length !== 1) throw new Error(`${models.length} semantic models are named "${modelName}" in "${workspaceName}"; the journey needs exactly one.`);
  return { workspaceId: workspaces[0].id, modelId: models[0].id };
}

export async function modelTruth() {
  const definition = await core('definition-apply.js');
  const { fingerprintParts } = await core('fingerprint.js');
  return {
    /** The parts of the model as Fabric holds them now. */
    parts: (workspaceId, modelId) => definition.getDefinition({ token: azureToken(FABRIC) }, workspaceId, modelId),
    fingerprint: (parts) => fingerprintParts(parts),
    changedPaths: (before, after) => definition.changedPartPaths(before, after),
  };
}

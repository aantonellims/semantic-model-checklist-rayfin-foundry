import type { AuthSettings } from '@/auth';
import { isSessionLost, SESSION_ENDED } from '@/session-recovery';

export type Item = { id: string; text: string; critical: boolean; /** Runs live queries, so it needs a backend step of its own. */ heavy?: boolean };
export type Section = { id: string; title: string; scope: string; items: Item[] };
export type Finding = {
  itemId: string; status: string; headline: string; evidence: string; recommendation: string; fixable: boolean;
  /** When the server last saved this verdict: a changed stamp is how the page tells that a step wrote it, whatever the verdict was before. */
  updatedAt?: string;
};
export type Run = { id: string; displayName: string; modelUrl: string; dataAgentUrl: string; agentModel: string; status: string; createdAt?: string };
export type FoundryHealth = { ready: boolean; model: string; agents: string[]; missing: string[]; message: string };
export type Fix = { summary: string; warnings: string[]; noFix: string; html: string; patch: string; zip: string };

export type Signoff = { done: boolean; updatedAt: string };
export type Signoffs = Record<string, Signoff>;
export type SettingKey = 'approvedForCopilot' | 'copilotMcpAccess';
export type SettingState = { state: 'not_requested' | 'requested' | 'attested' | 'failed'; method?: 'api' | 'manual'; at?: string; message?: string };
export type Approval = {
  ready: boolean; reasons: string[]; actionable: number; done: number; pendingItems: string[];
  unverified: { itemId: string; status: string }[]; settingsUrl: string; settings: Record<SettingKey, SettingState>;
};
export type Choice = { id: string; name: string };
export type Listing = { items: Choice[]; truncated: boolean };

export const STATUSES = ['pass', 'warn', 'fail', 'manual', 'not_applicable', 'error'];
/** Findings that ask the person to act, so they can be marked done. */
export const ACTIONABLE = ['warn', 'fail', 'manual'];
/** A critical check is shown with a badge, so the warning sign the checklist source puts in front of its text is dropped. */
export const checkTitle = (text: string) => text.replace(/^(?:\s|\u26A0\uFE0F?)+/u, '');

export function functionOutput(value: unknown): unknown {
  // Rayfin 1.36.2 decodes JSON-string outputs on the deployed transport.
  return typeof value === 'string' ? JSON.parse(value) : value;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
export function object(value: unknown): Record<string, unknown> {
  if (!isObject(value)) throw new Error('The server returned an invalid response.');
  return value;
}
export function string(value: unknown): string {
  if (typeof value !== 'string') throw new Error('The server returned an invalid text field.');
  return value;
}
export function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new Error('The server returned an invalid collection.');
  return value;
}
function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) throw new Error('The server returned an invalid count.');
  return value;
}
// The Rayfin client puts the class name of an error a function chose to show in front of its text; the user does not need it.
export const message = (error: unknown) => isSessionLost(error)
  ? SESSION_ENDED
  : error instanceof Error ? error.message.replace(/^UserThrown:\s*/, '') : 'Unexpected operation failure.';

export function sectionsFrom(value: unknown): Section[] {
  return array(value).map((entry) => {
    const section = object(entry);
    return {
      id: string(section.id), title: string(section.title), scope: string(section.scope),
      items: array(section.items).map((entry) => {
        const item = object(entry);
        return { id: string(item.id), text: string(item.text), critical: item.critical === true, ...(item.heavy === true ? { heavy: true } : {}) };
      }),
    };
  });
}
/** Cheap checks share a backend step in groups of `size`; each check that runs live queries gets a step to itself, after them. */
export function planBatches(items: Item[], size: number): Item[][] {
  const batches: Item[][] = [];
  const light = items.filter((item) => !item.heavy);
  for (let offset = 0; offset < light.length; offset += size) batches.push(light.slice(offset, offset + size));
  for (const item of items.filter((candidate) => candidate.heavy)) batches.push([item]);
  return batches;
}
export function findingsFrom(value: unknown): Finding[] {
  return array(value).map((entry) => {
    const item = object(entry);
    if (!STATUSES.includes(string(item.status))) {
      throw new Error('The server returned an invalid finding status.');
    }
    return {
      itemId: string(item.itemId), status: string(item.status), headline: string(item.headline),
      evidence: string(item.evidence), recommendation: string(item.recommendation), fixable: item.fixable === true,
      ...(typeof item.updatedAt === 'string' && item.updatedAt ? { updatedAt: item.updatedAt } : {}),
    };
  });
}
export function validateResults(value: unknown, currentSections: Section[]) {
  const next = findingsFrom(value);
  const ids = new Set(currentSections.flatMap((section) => section.items.map((item) => item.id)));
  if (new Set(next.map((finding) => finding.itemId)).size !== next.length || next.some((finding) => !ids.has(finding.itemId))) {
    throw new Error('The saved findings do not match this checklist. Reload the model before continuing.');
  }
  return next;
}

export function runFrom(value: unknown): Run {
  const run = object(value);
  return {
    id: string(run.id), displayName: string(run.displayName), modelUrl: string(run.modelUrl),
    dataAgentUrl: string(run.dataAgentUrl), agentModel: typeof run.agentModel === 'string' ? run.agentModel : '', status: string(run.status),
    ...(typeof run.createdAt === 'string' && run.createdAt ? { createdAt: run.createdAt } : {}),
  };
}
export function healthFrom(value: unknown): FoundryHealth {
  const health = object(value);
  return {
    ready: health.ready === true, model: typeof health.model === 'string' ? health.model : '',
    agents: array(health.agents).map(string), missing: array(health.missing).map(string),
    message: typeof health.message === 'string' ? health.message : '',
  };
}

export function signoffsFrom(value: unknown): Signoffs {
  if (value === undefined || value === null) return {};
  return Object.fromEntries(Object.entries(object(value)).map(([itemId, entry]) => {
    const signoff = object(entry);
    return [itemId, { done: signoff.done === true, updatedAt: typeof signoff.updatedAt === 'string' ? signoff.updatedAt : '' }];
  }));
}

function settingFrom(value: unknown): SettingState {
  const setting = object(value);
  const state = string(setting.state);
  if (state !== 'not_requested' && state !== 'requested' && state !== 'attested' && state !== 'failed') {
    throw new Error('The server returned an invalid approval state.');
  }
  return {
    state,
    ...(setting.method === 'api' || setting.method === 'manual' ? { method: setting.method } : {}),
    ...(typeof setting.at === 'string' && setting.at ? { at: setting.at } : {}),
    ...(typeof setting.message === 'string' && setting.message ? { message: setting.message } : {}),
  };
}

/** Only https links are rendered, so a server value can never become a script URL. */
function httpsLink(value: unknown): string {
  if (typeof value !== 'string') return '';
  try {
    return new URL(value).protocol === 'https:' ? value : '';
  } catch {
    return '';
  }
}

export function approvalFrom(value: unknown): Approval {
  const approval = object(value);
  const settings = object(approval.settings);
  return {
    ready: approval.ready === true,
    reasons: array(approval.reasons).map(string),
    actionable: count(approval.actionable),
    done: count(approval.done),
    pendingItems: array(approval.pendingItems).map(string),
    unverified: array(approval.unverified).map((entry) => {
      const item = object(entry);
      return { itemId: string(item.itemId), status: string(item.status) };
    }),
    settingsUrl: httpsLink(approval.settingsUrl),
    settings: { approvedForCopilot: settingFrom(settings.approvedForCopilot), copilotMcpAccess: settingFrom(settings.copilotMcpAccess) },
  };
}

export function listingFrom(value: unknown): Listing {
  const listing = object(value);
  return {
    items: array(listing.items).map((entry) => {
      const item = object(entry);
      return { id: string(item.id), name: string(item.name) };
    }),
    truncated: listing.truncated === true,
  };
}

/** `null` means the deployment has no Microsoft sign-in registration. */
export function authSettingsFrom(value: unknown): AuthSettings | null {
  if (value === undefined || value === null) return null;
  const auth = object(value);
  const settings = {
    clientId: string(auth.clientId), tenantId: string(auth.tenantId), authority: string(auth.authority),
    scopes: array(auth.scopes).map(string), dataAgentScopes: array(auth.dataAgentScopes).map(string),
    approvalScopes: array(auth.approvalScopes).map(string),
  };
  if (!settings.clientId.trim() || !settings.scopes.length || !httpsLink(settings.authority)) {
    throw new Error('The server returned an incomplete Microsoft sign-in configuration.');
  }
  return settings;
}

export type Selection = { workspace?: Choice; model?: Choice; agentWorkspace?: Choice; agent?: Choice };

const portal = 'https://app.fabric.microsoft.com/groups';
/** Canonical portal URL of the chosen semantic model, or '' until a workspace and model are chosen. */
export function modelUrlOf(selection: Selection): string {
  const { workspace, model } = selection;
  return workspace && model ? `${portal}/${encodeURIComponent(workspace.id)}/semanticmodels/${encodeURIComponent(model.id)}` : '';
}
/** Canonical portal URL of the chosen Data Agent, or '' for none. */
export function dataAgentUrlOf(selection: Selection): string {
  const workspace = selection.agentWorkspace ?? selection.workspace;
  return workspace && selection.agent ? `${portal}/${encodeURIComponent(workspace.id)}/dataagents/${encodeURIComponent(selection.agent.id)}` : '';
}

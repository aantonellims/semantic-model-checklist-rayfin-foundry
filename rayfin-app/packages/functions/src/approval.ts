import { requireGuid } from './fabricItems.js';
import { assessReadiness, decisionOf, type Decision, type Readiness, type ReadinessInput } from './readiness.js';
import { SIGN_IN_AGAIN } from './userAuth.js';

/** Findings that ask the user to act: a verified problem or something only a person can confirm. */
export const ACTIONABLE_STATUSES = new Set(['warn', 'fail', 'manual']);
export const SETTINGS = ['approvedForCopilot', 'copilotMcpAccess'] as const;
export type SettingKey = (typeof SETTINGS)[number];

export interface SettingState {
  state: 'not_requested' | 'requested' | 'attested' | 'failed';
  method?: 'api' | 'manual';
  at?: string;
  message?: string;
}

export interface Gate {
  ready: boolean;
  reasons: string[];
  actionable: number;
  /** Actionable items the person handled: marked done, or kept as they are. */
  done: number;
  /** Of those, the ones kept as they are. */
  kept: number;
  pendingItems: string[];
  unverified: { itemId: string; status: string; decision: Decision }[];
  readiness: Readiness;
}

/**
 * The final approval is always available: it is the owner's decision. A showstopper that fails, a check without a result and an evaluation that is
 * missing, old or low are listed as advice (`reasons`), never as a lock. The items that need action lower the readiness score (see readiness.ts). A "done" or "kept" tick is the user's own decision, not evidence, so items that
 * were ticked but whose latest automated result is still a warning or failure are reported as unverified, with what the tick means.
 */
export function evaluateGate(input: ReadinessInput): Gate {
  const ids = input.sections.flatMap((section) => section.items.map((item) => item.id));
  const byItem = new Map(input.findings.map((finding) => [finding.itemId, finding.status]));
  const decided = new Map(input.signoffs.filter((signoff) => signoff.done).map((signoff) => [signoff.itemId, decisionOf(signoff.decision)]));
  const actionable = ids.filter((id) => ACTIONABLE_STATUSES.has(byItem.get(id) ?? ''));
  const pendingItems = actionable.filter((id) => !decided.has(id));
  const unverified = actionable.filter((id) => decided.has(id) && ['warn', 'fail'].includes(byItem.get(id) ?? ''))
    .map((itemId) => ({ itemId, status: byItem.get(itemId) as string, decision: decided.get(itemId) as Decision }));
  const kept = actionable.filter((id) => decided.get(id) === 'kept').length;
  const readiness = assessReadiness(input);
  const { blocking, missing, errored } = readiness;
  const reasons: string[] = [];
  if (!ids.length) reasons.push('There are no checklist items for this review.');
  if (missing) reasons.push(`${missing} check${missing === 1 ? ' has' : 's have'} not been run yet.`);
  if (errored) reasons.push(`${errored} check${errored === 1 ? ' could' : 's could'} not finish: run ${errored === 1 ? 'it' : 'them'} again to complete the picture.`);
  if (blocking.length) {
    const one = blocking.length === 1;
    reasons.push(`${blocking.length} ${one ? 'showstopper still fails' : 'showstoppers still fail'} (${blocking.join(', ')}). Fixing ${one ? 'it' : 'them'} first makes Copilot's answers more reliable, but the decision is yours.`);
  }
  // Enabling a model for Copilot is the owner's decision and is never blocked: what is open is advice (`reasons`), shown next to the approval.
  return {
    ready: true, reasons, actionable: actionable.length,
    done: actionable.length - pendingItems.length, kept, pendingItems, unverified, readiness,
  };
}

/** The most recent recorded outcome for each setting; settings never requested stay "not_requested". */
export function settingStates(rows: { setting: string; outcome: string; method: string; message: string; createdAt: Date | string }[]): Record<SettingKey, SettingState> {
  const result = Object.fromEntries(SETTINGS.map((setting) => [setting, { state: 'not_requested' } as SettingState])) as Record<SettingKey, SettingState>;
  const latest = new Map<string, { time: number; row: (typeof rows)[number] }>();
  for (const row of rows) {
    if (!['requested', 'attested', 'failed'].includes(row.outcome)) continue;
    const time = new Date(row.createdAt).getTime();
    const current = latest.get(row.setting);
    if (!current || time >= current.time) latest.set(row.setting, { time, row });
  }
  for (const setting of SETTINGS) {
    const entry = latest.get(setting);
    if (!entry) continue;
    const { row } = entry;
    result[setting] = {
      state: row.outcome as SettingState['state'], method: row.method === 'api' ? 'api' : 'manual',
      at: new Date(entry.time).toISOString(), ...(row.message ? { message: row.message } : {}),
    };
  }
  return result;
}

/** Portal page of the model (its model view): "Prep data for Copilot AI" is in its ribbon. The Copilot settings are not here: see copilotSettingsUrl. */
export function settingsUrl(workspaceId: string, modelId: string): string {
  return `https://app.fabric.microsoft.com/groups/${requireGuid(workspaceId, 'The workspace')}/datasets/${requireGuid(modelId, 'The model')}/details?experience=power-bi`;
}

/** The model's settings page in the portal, the one "Open settings page" leads to: "Approved for Copilot" and "Copilot and Microsoft's MCP tools" (under "Explore and AI access") are sections of it. */
export function copilotSettingsUrl(workspaceId: string, modelId: string): string {
  return `https://app.fabric.microsoft.com/groups/${requireGuid(workspaceId, 'The workspace')}/settings/datasets/${requireGuid(modelId, 'The model')}?experience=power-bi`;
}

const POWER_BI_API = 'https://api.powerbi.com/v1.0/myorg';

/**
 * One authenticated call that a forged, expired or revoked token cannot satisfy. Claim checks alone do not prove the
 * token is genuine (its signature is only verified by Fabric/Power BI), so steps that would otherwise never reach those
 * services - recording an attestation - and every review run first confirm the user can still read the model.
 */
export async function verifyModelAccess(token: string, workspaceId: string, modelId: string, signal?: AbortSignal): Promise<void> {
  const response = await fetch(`${POWER_BI_API}/groups/${requireGuid(workspaceId, 'The workspace')}/datasets/${requireGuid(modelId, 'The model')}`, {
    headers: { Authorization: `Bearer ${token}` }, signal: signal ?? AbortSignal.timeout(20_000),
  });
  if (response.status === 401) throw new Error(SIGN_IN_AGAIN);
  if (response.status === 403 || response.status === 404) throw new Error('Your Microsoft account does not have access to this semantic model (any more). Ask for access, then load the model again.');
  if (!response.ok) throw new Error(`Power BI could not confirm your access to the model (HTTP ${response.status}). Try again.`);
}

/**
 * Asks Power BI to let read-only users use Copilot and Microsoft's MCP tools on the model. This is the same
 * request the portal's "Copilot and Microsoft's MCP tools" toggle sends, but it is NOT a documented public API:
 * it can change or reject the caller. It is accepted (204, and the portal then shows the setting on) from the token
 * of the Azure CLI, and refused with HTTP 401 from the token of an app registration such as this app's sign-in. The
 * model metadata does not show the value, so a success only means the request was accepted and the user must
 * confirm the setting on the model's settings page.
 */
export async function requestCopilotMcpAccess(token: string, workspaceId: string, modelId: string, signal?: AbortSignal): Promise<{ ok: boolean; message: string }> {
  const workspace = requireGuid(workspaceId, 'The workspace');
  const model = requireGuid(modelId, 'The model');
  const call = async (method: 'GET' | 'POST', url: string, body?: unknown) => await fetch(url, {
    method, headers: { Authorization: `Bearer ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}), signal: signal ?? AbortSignal.timeout(30_000),
  });
  // The write is the call that an app's sign-in cannot make (verified in the portal on 2026-11-18: the same request with the Azure CLI's token answered 204 and turned the setting on, with the
  // token of this app, consented for Dataset.ReadWrite.All, it answered 401 and changed nothing), so a 401 there must not send people to ask for permissions that they already have.
  const refused = (status: number, write = false) => status === 401 && write
    ? 'Power BI does not accept this request from the app (HTTP 401): the endpoint behind the portal\'s switch is not open to the sign-in of an app, whatever its consent. Turn the setting on in the model settings and confirm it here (the manual steps).'
    : status === 401 || status === 403
      ? `Power BI rejected the request (HTTP ${status}). Changing this setting needs write access to the model and consent for the app to change it. Use the manual steps instead.`
      : status === 404 ? 'Power BI does not expose this setting API for this model. Use the manual steps instead.'
        : `Power BI could not apply the setting (HTTP ${status}). Use the manual steps instead.`;
  const dataset = await call('GET', `${POWER_BI_API}/groups/${workspace}/datasets/${model}`);
  if (!dataset.ok) return { ok: false, message: refused(dataset.status) };
  const context = (await dataset.json().catch(() => undefined) as Record<string, unknown> | undefined)?.['@odata.context'];
  let cluster: URL;
  try {
    cluster = new URL(String(context).slice(0, String(context).indexOf('/v1.0')));
  } catch {
    return { ok: false, message: 'Power BI did not return the model\'s regional endpoint. Use the manual steps instead.' };
  }
  if (cluster.protocol !== 'https:' || !/^[a-z0-9-]+(\.[a-z0-9-]+)*\.analysis\.windows\.net$/.test(cluster.hostname)) {
    return { ok: false, message: 'Power BI returned an unexpected regional endpoint, so the request was not sent. Use the manual steps instead.' };
  }
  const metadata = await call('GET', `${cluster.origin}/metadata/models/${model}`);
  if (!metadata.ok) return { ok: false, message: refused(metadata.status) };
  const internalId = ((await metadata.json().catch(() => undefined)) as { model?: { id?: unknown } } | undefined)?.model?.id;
  if (!(typeof internalId === 'number' && Number.isSafeInteger(internalId) && internalId > 0)) {
    return { ok: false, message: 'Power BI did not return the model\'s internal identifier. Use the manual steps instead.' };
  }
  const result = await call('POST', `${cluster.origin}/metadata/models/${internalId}/settings`, { restrictCopilotForReaders: false });
  if (result.status === 200 || result.status === 204) {
    return { ok: true, message: 'Power BI accepted the request. Power BI cannot confirm the value, so verify it in the model settings.' };
  }
  return { ok: false, message: refused(result.status, true) };
}

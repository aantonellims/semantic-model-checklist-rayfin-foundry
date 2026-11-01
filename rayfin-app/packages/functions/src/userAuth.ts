import type { StoreContext } from './store.js';

/** Both spellings of the Power BI service resource; the delegated token must target one of them. */
const POWER_BI_AUDIENCES = new Set(['https://analysis.windows.net/powerbi/api', '00000009-0000-0000-c000-000000000000']);
const SCOPE_PREFIX = 'https://analysis.windows.net/powerbi/api/';
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const fullScopes = (names: string[]) => names.map((name) => `${SCOPE_PREFIX}${name}`);
/** Requested when the user signs in: list workspaces/models, read a model definition, run read-only DAX. */
export const BASE_SCOPES = fullScopes(['Workspace.Read.All', 'Item.Read.All', 'SemanticModel.ReadWrite.All', 'Dataset.Read.All']);
/** Added only when a Data Agent definition or a report definition is read (Fabric requires item read/write to export a definition). */
export const DATA_AGENT_SCOPES = fullScopes(['Item.ReadWrite.All']);
/** Added only for the final approval action that changes model settings. */
export const APPROVAL_SCOPES = fullScopes(['Dataset.ReadWrite.All']);

export const SIGN_IN_AGAIN = 'Sign in again: your Microsoft sign-in is missing, expired or not valid for this app.';

export interface UserAuthConfig { clientId: string; tenantId: string }
export interface UserIdentity { oid: string; tenantId: string; name: string; scopes: string[]; expiresAt: number }

export interface AuthSettings {
  clientId: string; tenantId: string; authority: string; scopes: string[]; dataAgentScopes: string[]; approvalScopes: string[];
}

/** Sign-in is configured only when the deployment stored the sign-in app's client id next to the tenant id. */
export function userAuthConfig(ctx: Pick<StoreContext, 'Secrets'>): UserAuthConfig | undefined {
  try {
    const clientId = ctx.Secrets.USER_AUTH_CLIENT_ID;
    const tenantId = ctx.Secrets.FOUNDRY_TENANT_ID;
    if (typeof clientId === 'string' && GUID.test(clientId.trim()) && typeof tenantId === 'string' && GUID.test(tenantId.trim())) {
      return { clientId: clientId.trim().toLowerCase(), tenantId: tenantId.trim().toLowerCase() };
    }
  } catch {
    // Missing deployed secrets throw when read from the SDK's secret proxy.
  }
  return undefined;
}

export function requiredUserAuth(ctx: Pick<StoreContext, 'Secrets'>): UserAuthConfig {
  const config = userAuthConfig(ctx);
  if (!config) throw new Error('Microsoft sign-in is not configured for this deployment. Redeploy with the sign-in registration (see the README).');
  return config;
}

export function authSettings(config: UserAuthConfig | undefined): AuthSettings | null {
  if (!config) return null;
  return {
    clientId: config.clientId, tenantId: config.tenantId, authority: `https://login.microsoftonline.com/${config.tenantId}`,
    scopes: BASE_SCOPES, dataAgentScopes: DATA_AGENT_SCOPES, approvalScopes: APPROVAL_SCOPES,
  };
}

/**
 * Checks the claims of a delegated Microsoft Entra access token before the app uses it on the user's behalf.
 * The signature is deliberately not verified here: the token is only ever forwarded to Fabric/Power BI, which
 * verify it and enforce the user's own permissions. These checks reject tokens that were not issued to this
 * app's sign-in registration, for this tenant and the Power BI audience, or that are expired or app-only.
 * Nothing from the token is logged, stored or placed in an error message.
 */
export function validateUserToken(token: unknown, config: UserAuthConfig, now = Date.now()): UserIdentity {
  if (typeof token !== 'string' || token.length < 40 || token.length > 16_384) throw new Error(SIGN_IN_AGAIN);
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some((part) => !part || !/^[A-Za-z0-9_-]+$/.test(part))) throw new Error(SIGN_IN_AGAIN);
  let claims: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('invalid');
    claims = parsed as Record<string, unknown>;
  } catch {
    throw new Error(SIGN_IN_AGAIN);
  }
  const text = (name: string) => typeof claims[name] === 'string' ? (claims[name] as string) : '';
  const exp = claims.exp;
  if (typeof exp !== 'number' || !Number.isFinite(exp) || exp * 1000 <= now + 30_000) throw new Error(SIGN_IN_AGAIN);
  if (!POWER_BI_AUDIENCES.has(text('aud').replace(/\/+$/, ''))) throw new Error('This Microsoft sign-in was issued for a different service. Sign in again from this app.');
  const tenantId = text('tid').toLowerCase();
  if (tenantId !== config.tenantId || !text('iss').toLowerCase().includes(`/${tenantId}/`)) {
    throw new Error('This Microsoft sign-in belongs to a different tenant than this deployment.');
  }
  const client = (text('azp') || text('appid')).toLowerCase();
  if (client !== config.clientId) throw new Error('This Microsoft sign-in was not issued to this app. Sign in again from this app.');
  const oid = text('oid').toLowerCase();
  const scopes = text('scp').split(/\s+/).filter(Boolean);
  if (text('idtyp') === 'app' || !GUID.test(oid) || !scopes.length) throw new Error('A signed-in user is required; app-only tokens are not accepted.');
  return { oid, tenantId, name: (text('name') || text('preferred_username') || text('upn') || oid).slice(0, 200), scopes, expiresAt: exp * 1000 };
}

/** Token source for the Fabric/Power BI clients: always the signed-in user's own token, for Fabric only. */
export function userTokenProvider(token: string): (resource: string) => Promise<string> {
  return async (resource: string) => {
    if (resource !== 'https://api.fabric.microsoft.com') throw new Error('Only Fabric access is available to the checklist agents.');
    return token;
  };
}

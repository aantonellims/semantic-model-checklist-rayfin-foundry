import {
  InteractionRequiredAuthError, PublicClientApplication,
  type AccountInfo, type SilentRequest,
} from '@azure/msal-browser';
import { inFrame } from '@/frame';

/** What `getHostedState` returns when Microsoft sign-in is configured for the deployment. */
export type AuthSettings = {
  clientId: string; tenantId: string; authority: string;
  scopes: string[]; dataAgentScopes: string[]; approvalScopes: string[];
};
export type UserAccount = { id: string; name: string; username: string };
export type TokenOptions = { forceRefresh?: boolean };

export interface UserAuth {
  /**
   * Starts MSAL once and signs in the person who is already signed in to Fabric, without asking them anything. `hint` is that
   * person's e-mail. In order: the answer of a Microsoft sign-in this page has just come back from, an account cached for that
   * person, a hidden request that reuses their Microsoft session, and finally the page itself is sent to Microsoft, which (session
   * and approval in place) sends it straight back signed in. Inside a frame Microsoft cannot show anything, so it resolves to
   * nothing and the user finishes once in the app's own tab. It also resolves to nothing when there is no `hint` to sign in.
   */
  restore(hint?: string): Promise<UserAccount | undefined>;
  /** Sends this page to Microsoft to sign in (a full-page redirect, never a pop-up). It only returns, by rejecting, when that cannot happen. */
  signIn(hint?: string): Promise<never>;
  account(): UserAccount | undefined;
  /** Returns an access token for the scopes. When Microsoft needs the person again, the page is sent there; inside a frame it rejects instead. */
  getToken(scopes: string[], options?: TokenOptions): Promise<string>;
}

/** The page MSAL's hidden sign-in request returns to; it only relays the response to this window (see redirect.html). */
export const REDIRECT_PATH = '/redirect.html';

// Both markers live in this tab's session storage, next to MSAL's own cache, and are never read as credentials.
const OWNER_KEY = 'smc.signin.owner';
const REDIRECTED_KEY = 'smc.signin.redirected-at';
// A page that was sent to Microsoft and came back without being signed in is not sent again for this long, so a refusal never becomes a loop.
const REDIRECT_COOLDOWN_MS = 5 * 60_000;

const NOT_READY = 'Microsoft sign-in has not finished yet. Wait a moment, or reload the page.';
const OWN_TAB = 'Microsoft needs a one-time approval that cannot be shown inside Fabric. Open this app in its own browser tab to finish; after that it signs in by itself.';
const NOT_FINISHED = 'Microsoft sign-in did not finish. Try again. If it keeps happening, ask the app owner to check the sign-in app registration and its redirect URI.';
const NOT_STARTED = 'The browser did not go to Microsoft sign-in. Try again, or open this app in its own browser tab.';
const STORAGE_BLOCKED = 'This browser blocks the site storage Microsoft sign-in needs. Allow site data for this app, or open it in its own browser tab.';
const STILL_OPEN = 'Another Microsoft sign-in is still in progress. Wait for it to finish, or reload the page, then try again.';
const ADMIN_CONSENT = 'Your Microsoft Entra administrator must approve this app before you can sign in. Ask them to grant consent for the sign-in app.';
const CHECK_REGISTRATION = 'Ask the app owner to check the sign-in app registration.';

const CODE_MESSAGES: Record<string, string> = {
  user_cancelled: 'Microsoft sign-in was cancelled.',
  interaction_in_progress: STILL_OPEN,
  interaction_in_progress_cancelled: STILL_OPEN,
  timed_out: NOT_FINISHED,
  redirect_in_iframe: OWN_TAB,
  no_network_connectivity: 'Microsoft sign-in could not reach Microsoft. Check your network connection and try again.',
};
const DIRECTORY_MESSAGES: Record<string, string> = {
  AADSTS65001: 'Microsoft sign-in needs your consent for this app. Approve it when Microsoft asks, or ask your Microsoft Entra administrator to grant it.',
  AADSTS65004: 'The permissions this app needs were declined. Try again and approve them, or ask your Microsoft Entra administrator to grant them.',
  AADSTS90094: ADMIN_CONSENT,
  AADSTS90095: ADMIN_CONSENT,
  AADSTS50011: `The sign-in app registration does not list this page as a redirect URI. ${CHECK_REGISTRATION}`,
  AADSTS700016: `The sign-in app is not registered in this tenant. ${CHECK_REGISTRATION}`,
  AADSTS650053: `The sign-in app asks for a permission that does not exist. ${CHECK_REGISTRATION}`,
};

/** An error whose message is already safe to show: it never carries tokens, codes or account data. */
class AuthProblem extends Error {
  constructor(text: string) {
    super(text);
    this.name = 'AuthProblem';
  }
}

// MSAL 5 replaces error text with a documentation link, so users get a message chosen from the error code.
function describe(error: unknown): string {
  const fields = (error && typeof error === 'object' ? error : {}) as { errorCode?: unknown; errorMessage?: unknown };
  const directory = typeof fields.errorMessage === 'string' ? /AADSTS\d{3,7}/.exec(fields.errorMessage)?.[0] : undefined;
  if (directory && DIRECTORY_MESSAGES[directory]) return DIRECTORY_MESSAGES[directory];
  const code = typeof fields.errorCode === 'string' && /^[a-z0-9_.-]{1,64}$/i.test(fields.errorCode) ? fields.errorCode : '';
  if (code && CODE_MESSAGES[code]) return CODE_MESSAGES[code];
  const detail = [directory, code].filter(Boolean).join(', ');
  return `Microsoft sign-in failed${detail ? ` (${detail})` : ''}. Try again. ${CHECK_REGISTRATION}`;
}
const asProblem = (error: unknown) => error instanceof AuthProblem ? error : new AuthProblem(describe(error));

const toAccount = (info: AccountInfo): UserAccount => ({
  id: info.homeAccountId, name: info.name?.trim() || info.username, username: info.username,
});

const normalized = (value?: string) => value?.trim().toLowerCase() || undefined;

/** Whether the cached account is the person the hint names, whichever of their sign-in names the hint uses. */
function isPerson(info: AccountInfo, hint: string): boolean {
  const claims = (info.idTokenClaims ?? {}) as Record<string, unknown>;
  return [info.username, claims.email, claims.preferred_username, claims.upn].some((name) => typeof name === 'string' && normalized(name) === hint);
}

function remembered(key: string): string | undefined {
  try {
    return window.sessionStorage.getItem(key) ?? undefined;
  } catch {
    return undefined;
  }
}
function remember(key: string, value: string | undefined) {
  try {
    if (value === undefined) window.sessionStorage.removeItem(key); else window.sessionStorage.setItem(key, value);
  } catch {
    // Storage can be blocked inside a frame; the account then only lasts for this page load.
  }
}

function recentlyRedirected(): boolean {
  const at = Number(remembered(REDIRECTED_KEY));
  return Number.isFinite(at) && at > 0 && Date.now() - at < REDIRECT_COOLDOWN_MS;
}

/**
 * Wraps MSAL so the rest of the app never touches tokens except to pass one to a function call.
 * Tokens live only in MSAL's own session-storage cache: they are never logged, stored or put in URLs.
 *
 * The person is never asked to sign in with a button or a pop-up. Fabric already knows who they are, so the sign-in is silent whenever
 * Microsoft allows it, and a full-page redirect (which Microsoft completes by itself when a session and an approval exist) otherwise.
 */
export function createUserAuth(settings: AuthSettings): UserAuth {
  const pca = new PublicClientApplication({
    auth: { clientId: settings.clientId, authority: settings.authority, redirectUri: `${window.location.origin}${REDIRECT_PATH}` },
    cache: { cacheLocation: 'sessionStorage' },
    system: { loggerOptions: { loggerCallback: () => undefined, piiLoggingEnabled: false } },
  });
  let started: Promise<void> | undefined;
  let current: UserAccount | undefined;
  let returned: AuthProblem | undefined;
  let quiet: { hint: string; result: Promise<UserAccount | undefined> } | undefined;
  let leaving: Promise<never> | undefined;
  const restoring = new Map<string, Promise<UserAccount | undefined>>();

  function start() {
    started ??= (async () => {
      await pca.initialize();
      try {
        const result = await pca.handleRedirectPromise({ navigateToLoginRequestUrl: false });
        if (result) remember(REDIRECTED_KEY, undefined);
      } catch (error) {
        // Microsoft sent the page back with a refusal (consent declined, approval missing). It is reported once and does not stop the app.
        returned = asProblem(error);
      }
    })().catch((error: unknown) => {
      started = undefined;
      throw error;
    });
    return started;
  }

  function adopt(info: AccountInfo, hint: string | undefined): UserAccount {
    pca.setActiveAccount(info);
    current = toAccount(info);
    remember(OWNER_KEY, hint);
    return current;
  }

  // One hidden Microsoft request per person: a failure is not retried until the page is sent to Microsoft, and it never shows an error,
  // because "no Microsoft session / not yet approved / blocked by the browser" is expected and answered by the redirect.
  function signInQuietly(hint: string) {
    if (quiet?.hint !== hint) {
      quiet = {
        hint,
        result: Promise.resolve().then(() => pca.ssoSilent({ scopes: settings.scopes, loginHint: hint })).then(
          (result) => {
            remember(REDIRECTED_KEY, undefined);
            return adopt(result.account, hint);
          },
          () => undefined,
        ),
      };
    }
    return quiet.result;
  }

  // The page goes to Microsoft, which answers by sending it back to this same page; `handleRedirectPromise` then finishes the sign-in.
  function leave(scopes: string[], person: string | undefined): Promise<never> {
    if (inFrame()) return Promise.reject(new AuthProblem(OWN_TAB));
    if (leaving) return leaving;
    if (recentlyRedirected()) return Promise.reject(new AuthProblem(NOT_FINISHED));
    const going = (async (): Promise<never> => {
      remember(REDIRECTED_KEY, String(Date.now()));
      if (!remembered(REDIRECTED_KEY)) throw new AuthProblem(STORAGE_BLOCKED);
      // The cached account was already cleared if it belonged to somebody else, so what comes back is this person's.
      if (person) remember(OWNER_KEY, person);
      await pca.acquireTokenRedirect({
        scopes, redirectUri: window.location.origin, ...(person ? { loginHint: person } : { prompt: 'select_account' }),
      });
      // MSAL only returns when the browser did not leave in time.
      throw new AuthProblem(NOT_STARTED);
    })().catch((error: unknown) => {
      if (leaving === going) leaving = undefined;
      throw asProblem(error);
    });
    leaving = going;
    return going;
  }

  async function restoreFor(person: string | undefined): Promise<UserAccount | undefined> {
    await start();
    const refusal = returned;
    returned = undefined;
    const cached = pca.getActiveAccount() ?? pca.getAllAccounts()[0] ?? null;
    if (cached) {
      const owner = remembered(OWNER_KEY);
      if (!person || (owner ? owner === person : isPerson(cached, person))) {
        current = adopt(cached, person ?? owner);
        return current;
      }
      // Another Fabric user is signed in now: the previous person's Microsoft tokens must not be used for them.
      await pca.clearCache({ account: cached });
      pca.setActiveAccount(null);
      remember(OWNER_KEY, undefined);
    }
    current = undefined;
    if (refusal) throw refusal;
    if (!person) return undefined;
    current = await signInQuietly(person);
    if (current || inFrame()) return current;
    return leave(settings.scopes, person);
  }

  return {
    restore(hint) {
      const person = normalized(hint);
      const key = person ?? '';
      let run = restoring.get(key);
      if (!run) {
        run = restoreFor(person).catch((error: unknown) => {
          throw asProblem(error);
        }).finally(() => { restoring.delete(key); });
        restoring.set(key, run);
      }
      return run;
    },
    async signIn(hint) {
      try {
        await start();
        // An explicit retry is never mistaken for a loop.
        remember(REDIRECTED_KEY, undefined);
        return await leave(settings.scopes, normalized(hint) ?? remembered(OWNER_KEY));
      } catch (error) {
        throw asProblem(error);
      }
    },
    account: () => current,
    async getToken(scopes, tokenOptions = {}) {
      const wanted = [...new Set(scopes.filter(Boolean))];
      if (!wanted.length) throw new AuthProblem('No Microsoft access was requested.');
      try {
        await start();
        const account = pca.getActiveAccount();
        if (!account) throw new AuthProblem(NOT_READY);
        const request: SilentRequest = { scopes: wanted, account };
        try {
          const silent = await pca.acquireTokenSilent(tokenOptions.forceRefresh ? { ...request, forceRefresh: true } : request);
          remember(REDIRECTED_KEY, undefined);
          return silent.accessToken;
        } catch (error) {
          if (!(error instanceof InteractionRequiredAuthError)) throw error;
        }
        // Microsoft needs the person again (a session that ended, or an approval this page has not been given yet).
        return await leave(wanted, remembered(OWNER_KEY) ?? normalized(account.username));
      } catch (error) {
        throw asProblem(error);
      }
    },
  };
}

import {
  InteractionRequiredAuthError, PublicClientApplication,
  type AccountInfo, type AuthenticationResult, type SilentRequest,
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
   * Starts MSAL once and returns the Microsoft account to use in this browser tab.
   * `hint` is the e-mail of the Fabric account already signed in to the app. An account cached for that same person is reused;
   * otherwise Microsoft is asked, without opening any window, to sign that person in. It resolves to nothing when one click is
   * still needed: no Microsoft session in this browser, the app not yet approved, or a browser that blocks the hidden request.
   */
  restore(hint?: string): Promise<UserAccount | undefined>;
  /** Opens the Microsoft sign-in window. With a `hint` that account is preselected, so nothing has to be typed or chosen. */
  signIn(hint?: string): Promise<UserAccount>;
  /** Removes this app's Microsoft tokens from the browser; the Microsoft session itself is not ended. */
  signOut(): Promise<void>;
  account(): UserAccount | undefined;
  /** Returns an access token for the scopes, asking the user only when consent or sign-in is required. */
  getToken(scopes: string[], options?: TokenOptions): Promise<string>;
}

/** The page MSAL returns the sign-in popup to; it only relays the response to this window (see redirect.html). */
export const REDIRECT_PATH = '/redirect.html';
/** The first-party page that opens the Microsoft window for an app embedded in a frame (see relay.html). */
export const RELAY_PATH = '/relay.html';

// Both markers live in this tab's session storage, next to MSAL's own cache, and are never read as credentials.
const OWNER_KEY = 'smc.signin.owner';
const SIGNED_OUT_KEY = 'smc.signin.signed-out';
const POPUP_WAIT_MS = 5 * 60_000;

const SIGN_IN_FIRST = 'Sign in with Microsoft first.';
const DIFFERENT_ACCOUNT = 'That Microsoft sign-in used a different account than the one signed in here. Sign out, then sign in with the account you want to use.';
const POPUP_BLOCKED = 'The Microsoft sign-in window was blocked. Allow pop-ups for this site, then try again.';
const STILL_OPEN = 'Another Microsoft sign-in window is still open. Finish or close it, then try again.';
const NOT_FINISHED = 'Microsoft sign-in did not finish. Close any open sign-in window and try again. If it keeps happening, ask the app owner to check the sign-in app registration and its redirect URI.';
const IN_A_FRAME = 'Microsoft sign-in cannot open from inside an embedded frame. Open this app in its own browser tab and try again.';
const FRAME_NOT_FINISHED = 'Microsoft sign-in did not finish from inside Fabric. Allow pop-ups for this site and try again, or open this app in its own browser tab.';
const ADMIN_CONSENT = 'Your Microsoft Entra administrator must approve this app before you can sign in. Ask them to grant consent for the sign-in app.';
const CHECK_REGISTRATION = 'Ask the app owner to check the sign-in app registration.';

const CODE_MESSAGES: Record<string, string> = {
  user_cancelled: 'Microsoft sign-in was cancelled.',
  popup_window_error: POPUP_BLOCKED,
  empty_window_error: POPUP_BLOCKED,
  interaction_in_progress: STILL_OPEN,
  interaction_in_progress_cancelled: STILL_OPEN,
  timed_out: NOT_FINISHED,
  redirect_bridge_empty_response: NOT_FINISHED,
  block_nested_popups: IN_A_FRAME,
  redirect_in_iframe: IN_A_FRAME,
  popup_relay_unsupported_flow: IN_A_FRAME,
  no_network_connectivity: 'Microsoft sign-in could not reach Microsoft. Check your network connection and try again.',
};
const DIRECTORY_MESSAGES: Record<string, string> = {
  AADSTS65001: 'Microsoft sign-in needs your consent for this app. Approve it in the sign-in window, or ask your Microsoft Entra administrator to grant it.',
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
  if (code && CODE_MESSAGES[code]) {
    // Inside a cross-site frame the sign-in window answers through a relay page; when it never answers, the window was most likely blocked.
    return CODE_MESSAGES[code] === NOT_FINISHED && inFrame() ? FRAME_NOT_FINISHED : CODE_MESSAGES[code];
  }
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

/**
 * Wraps MSAL so the rest of the app never touches tokens except to pass one to a function call.
 * Tokens live only in MSAL's own session-storage cache: they are never logged, stored or put in URLs.
 */
export function createUserAuth(settings: AuthSettings, options: { redirectUri?: string; relayUri?: string } = {}): UserAuth {
  const redirectUri = options.redirectUri ?? `${window.location.origin}${REDIRECT_PATH}`;
  const pca = new PublicClientApplication({
    auth: {
      clientId: settings.clientId, authority: settings.authority, redirectUri,
      // The browser keeps a frame's storage apart from a pop-up's, so inside Fabric the pop-up answers through a page of this app instead.
      ...(inFrame() ? { popupRelayUri: options.relayUri ?? RELAY_PATH } : {}),
    },
    cache: { cacheLocation: 'sessionStorage' },
    // First-time consent and multi-factor prompts take longer than MSAL's default minute, and a timeout closes the window mid-sign-in.
    system: { popupBridgeTimeout: POPUP_WAIT_MS, loggerOptions: { loggerCallback: () => undefined, piiLoggingEnabled: false } },
  });
  let started: Promise<void> | undefined;
  let current: UserAccount | undefined;
  let quiet: { hint: string; result: Promise<UserAccount | undefined> } | undefined;
  let queue: Promise<void> = Promise.resolve();
  let ahead = 0;

  function start() {
    started ??= (async () => {
      await pca.initialize();
      await pca.handleRedirectPromise({ navigateToLoginRequestUrl: false });
    })().catch((error: unknown) => {
      started = undefined;
      throw error;
    });
    return started;
  }

  function adopt(info: AccountInfo, hint: string | undefined): UserAccount {
    pca.setActiveAccount(info);
    current = toAccount(info);
    remember(SIGNED_OUT_KEY, undefined);
    remember(OWNER_KEY, hint);
    return current;
  }

  // One hidden Microsoft request per person: a failure is not retried until the user acts, and it never shows an error,
  // because "no Microsoft session / not yet approved" is expected and answered by the sign-in button.
  function signInQuietly(hint: string) {
    if (quiet?.hint !== hint) {
      quiet = {
        hint,
        result: Promise.resolve().then(() => pca.ssoSilent({ scopes: settings.scopes, loginHint: hint })).then(
          (result) => adopt(result.account, hint),
          () => undefined,
        ),
      };
    }
    return quiet.result;
  }

  // Browsers allow one MSAL pop-up at a time, so interactive requests run in turn.
  function exclusive(work: (waited: boolean) => Promise<AuthenticationResult>) {
    const waited = ahead > 0;
    ahead += 1;
    const run = queue.then(() => work(waited));
    const settle = () => { ahead -= 1; };
    queue = run.then(settle, settle);
    return run;
  }

  return {
    async restore(hint) {
      try {
        await start();
        const person = normalized(hint);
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
        if (!person || remembered(SIGNED_OUT_KEY)) return undefined;
        current = await signInQuietly(person);
        return current;
      } catch (error) {
        throw asProblem(error);
      }
    },
    async signIn(hint) {
      try {
        await start();
        const person = normalized(hint);
        const result = await exclusive(() => pca.loginPopup({ scopes: settings.scopes, ...(person ? { loginHint: person } : { prompt: 'select_account' }) }));
        return adopt(result.account, person);
      } catch (error) {
        throw asProblem(error);
      }
    },
    async signOut() {
      try {
        await start();
        const active = pca.getActiveAccount();
        if (active) await pca.clearCache({ account: active });
        pca.setActiveAccount(null);
        current = undefined;
        quiet = undefined;
        remember(OWNER_KEY, undefined);
        // A deliberate sign-out must not be undone by the next automatic sign-in in this tab.
        remember(SIGNED_OUT_KEY, '1');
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
        if (!account) throw new AuthProblem(SIGN_IN_FIRST);
        const request: SilentRequest = { scopes: wanted, account };
        try {
          const silent = await pca.acquireTokenSilent(tokenOptions.forceRefresh ? { ...request, forceRefresh: true } : request);
          return silent.accessToken;
        } catch (error) {
          if (!(error instanceof InteractionRequiredAuthError)) throw error;
        }
        const result = await exclusive(async (waited) => {
          if (waited) {
            try {
              return await pca.acquireTokenSilent(request);
            } catch (error) {
              if (!(error instanceof InteractionRequiredAuthError)) throw error;
            }
          }
          return pca.acquireTokenPopup(request);
        });
        if (result.account.homeAccountId !== account.homeAccountId) throw new AuthProblem(DIFFERENT_ACCOUNT);
        return result.accessToken;
      } catch (error) {
        throw asProblem(error);
      }
    },
  };
}

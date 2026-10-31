import {
  InteractionRequiredAuthError, PublicClientApplication,
  type AccountInfo, type AuthenticationResult, type SilentRequest,
} from '@azure/msal-browser';

/** What `getHostedState` returns when Microsoft sign-in is configured for the deployment. */
export type AuthSettings = {
  clientId: string; tenantId: string; authority: string;
  scopes: string[]; dataAgentScopes: string[]; approvalScopes: string[];
};
export type UserAccount = { id: string; name: string; username: string };
export type TokenOptions = { forceRefresh?: boolean };

export interface UserAuth {
  /** Starts MSAL once and returns the account cached for this browser tab, if any. */
  restore(): Promise<UserAccount | undefined>;
  signIn(): Promise<UserAccount>;
  /** Removes this app's Microsoft tokens from the browser; the Microsoft session itself is not ended. */
  signOut(): Promise<void>;
  account(): UserAccount | undefined;
  /** Returns an access token for the scopes, asking the user only when consent or sign-in is required. */
  getToken(scopes: string[], options?: TokenOptions): Promise<string>;
}

/** The page MSAL returns the sign-in popup to; it only relays the response to this window (see redirect.html). */
export const REDIRECT_PATH = '/redirect.html';

const SIGN_IN_FIRST = 'Sign in with Microsoft first.';
const DIFFERENT_ACCOUNT = 'That Microsoft sign-in used a different account than the one signed in here. Sign out, then sign in with the account you want to use.';
const POPUP_BLOCKED = 'The Microsoft sign-in window was blocked. Allow pop-ups for this site, then try again.';
const STILL_OPEN = 'Another Microsoft sign-in window is still open. Finish or close it, then try again.';
const NOT_FINISHED = 'Microsoft sign-in did not finish. Close any open sign-in window and try again. If it keeps happening, ask the app owner to check the sign-in app registration and its redirect URI.';
const IN_A_FRAME = 'Microsoft sign-in cannot open from inside an embedded frame. Open this app in its own browser tab and try again.';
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
    // Browsers partition storage inside a cross-site frame, so a sign-in window opened from one cannot answer the app.
    return CODE_MESSAGES[code] === NOT_FINISHED && embedded() ? IN_A_FRAME : CODE_MESSAGES[code];
  }
  const detail = [directory, code].filter(Boolean).join(', ');
  return `Microsoft sign-in failed${detail ? ` (${detail})` : ''}. Try again. ${CHECK_REGISTRATION}`;
}
const asProblem = (error: unknown) => error instanceof AuthProblem ? error : new AuthProblem(describe(error));
const embedded = () => {
  try {
    return window.self !== window.top;
  } catch {
    return true;
  }
};

const toAccount = (info: AccountInfo): UserAccount => ({
  id: info.homeAccountId, name: info.name?.trim() || info.username, username: info.username,
});

/**
 * Wraps MSAL so the rest of the app never touches tokens except to pass one to a function call.
 * Tokens live only in MSAL's own session-storage cache: they are never logged, stored or put in URLs.
 */
export function createUserAuth(settings: AuthSettings, options: { redirectUri?: string } = {}): UserAuth {
  const redirectUri = options.redirectUri ?? `${window.location.origin}${REDIRECT_PATH}`;
  const pca = new PublicClientApplication({
    auth: { clientId: settings.clientId, authority: settings.authority, redirectUri },
    cache: { cacheLocation: 'sessionStorage' },
    system: { loggerOptions: { loggerCallback: () => undefined, piiLoggingEnabled: false } },
  });
  let started: Promise<void> | undefined;
  let current: UserAccount | undefined;
  let queue: Promise<void> = Promise.resolve();
  let ahead = 0;

  function start() {
    started ??= (async () => {
      await pca.initialize();
      await pca.handleRedirectPromise({ navigateToLoginRequestUrl: false });
      const cached = pca.getActiveAccount() ?? pca.getAllAccounts()[0] ?? null;
      if (cached) pca.setActiveAccount(cached);
      current = cached ? toAccount(cached) : undefined;
    })().catch((error: unknown) => {
      started = undefined;
      throw error;
    });
    return started;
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
    async restore() {
      try {
        await start();
        return current;
      } catch (error) {
        throw asProblem(error);
      }
    },
    async signIn() {
      try {
        await start();
        const result = await exclusive(() => pca.loginPopup({ scopes: settings.scopes, prompt: 'select_account' }));
        pca.setActiveAccount(result.account);
        current = toAccount(result.account);
        return current;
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

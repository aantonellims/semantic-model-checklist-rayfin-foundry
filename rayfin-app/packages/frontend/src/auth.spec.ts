import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createUserAuth, REDIRECT_PATH, type AuthSettings } from '@/auth';

const msal = vi.hoisted(() => {
  class InteractionRequiredAuthError extends Error {
    errorCode = 'interaction_required';
  }
  return {
    configs: [] as unknown[],
    InteractionRequiredAuthError,
    instance: {
      initialize: vi.fn(), handleRedirectPromise: vi.fn(), acquireTokenSilent: vi.fn(), acquireTokenRedirect: vi.fn(), ssoSilent: vi.fn(),
      getActiveAccount: vi.fn(), getAllAccounts: vi.fn(), setActiveAccount: vi.fn(), clearCache: vi.fn(),
    },
  };
});
vi.mock('@azure/msal-browser', () => {
  class PublicClientApplication {
    constructor(config: unknown) {
      msal.configs.push(config);
      Object.assign(this, msal.instance);
    }
  }
  return { PublicClientApplication, InteractionRequiredAuthError: msal.InteractionRequiredAuthError };
});

const settings: AuthSettings = {
  clientId: '00000000-0000-0000-0000-000000000900', tenantId: '00000000-0000-0000-0000-000000000901',
  authority: 'https://login.microsoftonline.com/00000000-0000-0000-0000-000000000901',
  scopes: ['https://analysis.windows.net/powerbi/api/Workspace.Read.All', 'https://analysis.windows.net/powerbi/api/Item.Read.All'],
  dataAgentScopes: ['https://analysis.windows.net/powerbi/api/Item.ReadWrite.All'],
  approvalScopes: ['https://analysis.windows.net/powerbi/api/Dataset.ReadWrite.All'],
};
const info = { homeAccountId: 'home-1', name: 'Test User', username: 'test.user@example.com' };
const account = { id: 'home-1', name: 'Test User', username: 'test.user@example.com' };
const jwt = '******';
const interaction = () => new msal.InteractionRequiredAuthError();
const failure = (errorCode: string, errorMessage = '') => Object.assign(new Error(`${jwt} should never be shown`), { errorCode, errorMessage });

const OWNER = 'smc.signin.owner';
const REDIRECTED = 'smc.signin.redirected-at';
const fabricUser = 'Test.User@Example.com';
const person = 'test.user@example.com';

const NOT_READY = 'Microsoft sign-in has not finished yet. Wait a moment, or reload the page.';
const OWN_TAB = 'Microsoft needs a one-time approval that cannot be shown inside Fabric. Open this app in its own browser tab to finish; after that it signs in by itself.';
const NOT_FINISHED = 'Microsoft sign-in did not finish. Try again. If it keeps happening, ask the app owner to check the sign-in app registration and its redirect URI.';
const NOT_STARTED = 'The browser did not go to Microsoft sign-in. Try again, or open this app in its own browser tab.';
const STORAGE_BLOCKED = 'This browser blocks the site storage Microsoft sign-in needs. Allow site data for this app, or open it in its own browser tab.';

const nothingCached = () => {
  msal.instance.getActiveAccount.mockReturnValue(null);
  msal.instance.getAllAccounts.mockReturnValue([]);
};
/** Runs the body as if the app were shown inside another page, as Fabric shows it. */
async function inAFrame(body: () => Promise<void>) {
  vi.stubGlobal('top', {});
  try {
    expect(window.self).not.toBe(window.top);
    await body();
  } finally {
    vi.unstubAllGlobals();
  }
}
/** The page is sent to Microsoft with this request; the sign-in never settles here because the page is gone. */
const wentToMicrosoft = (request: unknown) => vi.waitFor(() => expect(msal.instance.acquireTokenRedirect).toHaveBeenCalledWith(request));

beforeEach(() => {
  vi.resetAllMocks();
  window.sessionStorage.clear();
  msal.configs.length = 0;
  msal.instance.initialize.mockResolvedValue(undefined);
  msal.instance.handleRedirectPromise.mockResolvedValue(null);
  msal.instance.getActiveAccount.mockReturnValue(info);
  msal.instance.getAllAccounts.mockReturnValue([info]);
  msal.instance.ssoSilent.mockResolvedValue({ account: info, accessToken: jwt });
  msal.instance.acquireTokenSilent.mockResolvedValue({ account: info, accessToken: 'silent-token' });
  msal.instance.acquireTokenRedirect.mockReturnValue(new Promise(() => undefined));
  msal.instance.clearCache.mockResolvedValue(undefined);
});
afterEach(() => vi.restoreAllMocks());

describe('Microsoft sign-in wrapper', () => {
  it('configures a single-page app that caches only in session storage, never logs, and has no pop-up settings', async () => {
    const auth = createUserAuth(settings);
    await auth.restore();
    expect(msal.configs).toHaveLength(1);
    expect(msal.configs[0]).toEqual({
      auth: { clientId: settings.clientId, authority: settings.authority, redirectUri: `${window.location.origin}${REDIRECT_PATH}` },
      cache: { cacheLocation: 'sessionStorage' },
      system: { loggerOptions: { loggerCallback: expect.any(Function), piiLoggingEnabled: false } },
    });
    expect(REDIRECT_PATH).toBe('/redirect.html');
  });

  it('initializes and handles the redirect once, however many calls are made', async () => {
    const auth = createUserAuth(settings);
    await Promise.all([auth.restore(), auth.restore(), auth.getToken(settings.scopes)]);
    await auth.getToken(settings.scopes);
    expect(msal.instance.initialize).toHaveBeenCalledTimes(1);
    expect(msal.instance.handleRedirectPromise).toHaveBeenCalledTimes(1);
    expect(msal.instance.handleRedirectPromise).toHaveBeenCalledWith({ navigateToLoginRequestUrl: false });
  });

  it('can start again after a failed start', async () => {
    msal.instance.initialize.mockRejectedValueOnce(failure('storage_unavailable'));
    const auth = createUserAuth(settings);
    await expect(auth.restore()).rejects.toThrow(/Microsoft sign-in failed \(storage_unavailable\)/);
    await expect(auth.restore()).resolves.toEqual(account);
    expect(msal.instance.initialize).toHaveBeenCalledTimes(2);
  });

  it('restores the account cached for this tab and makes it the active account', async () => {
    msal.instance.getActiveAccount.mockReturnValue(null);
    const auth = createUserAuth(settings);
    expect(auth.account()).toBeUndefined();
    await expect(auth.restore()).resolves.toEqual(account);
    expect(msal.instance.setActiveAccount).toHaveBeenCalledWith(info);
    expect(auth.account()?.name).toBe('Test User');
  });

  it('has no account, and does not leave the page, when nothing is cached and no Fabric account is known', async () => {
    nothingCached();
    await expect(createUserAuth(settings).restore()).resolves.toBeUndefined();
    expect(msal.instance.acquireTokenRedirect).not.toHaveBeenCalled();
  });

  it('falls back to the username when the account has no name', async () => {
    msal.instance.getActiveAccount.mockReturnValue({ ...info, name: ' ' });
    await expect(createUserAuth(settings).restore()).resolves.toMatchObject({ name: 'test.user@example.com' });
  });

  it('returns a silent token without leaving the page when none is needed', async () => {
    const auth = createUserAuth(settings);
    await expect(auth.getToken(settings.scopes)).resolves.toBe('silent-token');
    expect(msal.instance.acquireTokenSilent).toHaveBeenCalledWith({ scopes: settings.scopes, account: info });
    expect(msal.instance.acquireTokenRedirect).not.toHaveBeenCalled();
  });

  it('removes duplicate scopes and can force a refresh', async () => {
    const auth = createUserAuth(settings);
    await auth.getToken([...settings.scopes, ...settings.scopes, ...settings.approvalScopes], { forceRefresh: true });
    expect(msal.instance.acquireTokenSilent).toHaveBeenCalledWith({ scopes: [...settings.scopes, ...settings.approvalScopes], account: info, forceRefresh: true });
  });

  it('sends the page to Microsoft only when interaction is required, for the same scopes and the same person, never opening a pop-up', async () => {
    msal.instance.acquireTokenSilent.mockRejectedValue(interaction());
    window.sessionStorage.setItem(OWNER, person);
    const auth = createUserAuth(settings);
    const scopes = [...settings.scopes, ...settings.approvalScopes];
    void auth.getToken(scopes).catch(() => undefined);
    await wentToMicrosoft({ scopes, redirectUri: window.location.origin, loginHint: person });
    expect(msal.instance.acquireTokenSilent).toHaveBeenCalledTimes(1);
    expect(msal.instance.acquireTokenRedirect).toHaveBeenCalledTimes(1);
  });

  it('does not leave the page for other failures and explains them without leaking details', async () => {
    msal.instance.acquireTokenSilent.mockRejectedValue(failure('no_network_connectivity'));
    const auth = createUserAuth(settings);
    const error = await auth.getToken(settings.scopes).catch((reason: Error) => reason);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('Microsoft sign-in could not reach Microsoft. Check your network connection and try again.');
    expect(msal.instance.acquireTokenRedirect).not.toHaveBeenCalled();
  });

  it('asks the user to wait when there is no account yet', async () => {
    nothingCached();
    const auth = createUserAuth(settings);
    await expect(auth.getToken(settings.scopes)).rejects.toThrow(NOT_READY);
    expect(msal.instance.acquireTokenSilent).not.toHaveBeenCalled();
  });

  it('sends the page to Microsoft once, however many requests need it at the same time', async () => {
    msal.instance.acquireTokenSilent.mockRejectedValue(interaction());
    const auth = createUserAuth(settings);
    void auth.getToken(settings.scopes).catch(() => undefined);
    void auth.getToken(settings.scopes).catch(() => undefined);
    void auth.getToken([...settings.scopes, ...settings.approvalScopes]).catch(() => undefined);
    await vi.waitFor(() => expect(msal.instance.acquireTokenSilent).toHaveBeenCalledTimes(3));
    await vi.waitFor(() => expect(msal.instance.acquireTokenRedirect).toHaveBeenCalled());
    expect(msal.instance.acquireTokenRedirect).toHaveBeenCalledTimes(1);
  });

  it('never opens a Microsoft page from inside a frame: it explains that the app\'s own tab is needed', async () => {
    msal.instance.acquireTokenSilent.mockRejectedValue(interaction());
    await inAFrame(async () => {
      const auth = createUserAuth(settings);
      await expect(auth.getToken(settings.scopes)).rejects.toMatchObject({ message: OWN_TAB });
      await expect(auth.signIn(fabricUser)).rejects.toMatchObject({ message: OWN_TAB });
    });
    expect(msal.instance.acquireTokenRedirect).not.toHaveBeenCalled();
  });

  it('says so when the browser did not leave for Microsoft in time, and lets the user try again', async () => {
    msal.instance.acquireTokenRedirect.mockResolvedValueOnce(undefined);
    const auth = createUserAuth(settings);
    await expect(auth.signIn(fabricUser)).rejects.toMatchObject({ message: NOT_STARTED });
    void auth.signIn(fabricUser).catch(() => undefined);
    await vi.waitFor(() => expect(msal.instance.acquireTokenRedirect).toHaveBeenCalledTimes(2));
  });

  it.each([
    ['user_cancelled', '', 'Microsoft sign-in was cancelled.'],
    ['interaction_in_progress', '', 'Another Microsoft sign-in is still in progress. Wait for it to finish, or reload the page, then try again.'],
    ['timed_out', '', NOT_FINISHED],
    ['redirect_in_iframe', '', OWN_TAB],
    ['invalid_grant', 'AADSTS65001: The user or administrator has not consented to use the application.', 'Microsoft sign-in needs your consent for this app. Approve it when Microsoft asks, or ask your Microsoft Entra administrator to grant it.'],
    ['access_denied', 'AADSTS65004: User declined to consent to access the app.', 'The permissions this app needs were declined. Try again and approve them, or ask your Microsoft Entra administrator to grant them.'],
    ['access_denied', 'AADSTS90094: Admin approval required.', 'Your Microsoft Entra administrator must approve this app before you can sign in. Ask them to grant consent for the sign-in app.'],
    ['invalid_request', 'AADSTS50011: The redirect URI does not match.', 'The sign-in app registration does not list this page as a redirect URI. Ask the app owner to check the sign-in app registration.'],
  ])('explains the %s answer Microsoft sends back to the page in plain words (%#)', async (code, detail, expected) => {
    nothingCached();
    msal.instance.handleRedirectPromise.mockRejectedValue(failure(code, detail));
    await expect(createUserAuth(settings).restore(fabricUser)).rejects.toMatchObject({ message: expected });
    expect(msal.instance.ssoSilent).not.toHaveBeenCalled();
    expect(msal.instance.acquireTokenRedirect).not.toHaveBeenCalled();
  });

  it('names an unknown error by its codes only, never by its text', async () => {
    nothingCached();
    msal.instance.handleRedirectPromise.mockRejectedValue(failure('brand_new_error', `AADSTS999999: ${jwt}`));
    const error = await createUserAuth(settings).restore(fabricUser).catch((reason: Error) => reason);
    expect((error as Error).message).toBe('Microsoft sign-in failed (AADSTS999999, brand_new_error). Try again. Ask the app owner to check the sign-in app registration.');
    expect((error as Error).message).not.toContain('eyJ');
  });

  it('never logs a token, even when sign-in and token requests fail', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) => vi.spyOn(console, method).mockImplementation(() => undefined));
    const auth = createUserAuth(settings);
    await auth.restore(fabricUser);
    await auth.getToken(settings.scopes);
    msal.instance.acquireTokenSilent.mockRejectedValue(failure('invalid_grant', `AADSTS70000: ${jwt}`));
    await auth.getToken(settings.scopes).catch(() => undefined);
    msal.instance.acquireTokenRedirect.mockRejectedValue(failure('invalid_client', jwt));
    await auth.signIn(fabricUser).catch(() => undefined);
    expect(JSON.stringify(spies.flatMap((spy) => spy.mock.calls))).not.toContain('eyJ');
    expect(JSON.stringify(spies.flatMap((spy) => spy.mock.calls))).not.toContain('silent-token');
  });
});

describe('automatic sign-in as the Fabric account', () => {
  it('asks Microsoft, without leaving the page, to sign in the hinted person when nothing is cached, and remembers who it was for', async () => {
    nothingCached();
    const auth = createUserAuth(settings);
    await expect(auth.restore(` ${fabricUser} `)).resolves.toEqual(account);
    expect(msal.instance.ssoSilent).toHaveBeenCalledWith({ scopes: settings.scopes, loginHint: person });
    expect(msal.instance.acquireTokenRedirect).not.toHaveBeenCalled();
    expect(msal.instance.setActiveAccount).toHaveBeenCalledWith(info);
    expect(window.sessionStorage.getItem(OWNER)).toBe(person);
    expect(auth.account()?.name).toBe('Test User');
  });

  it('reuses the account cached for the same person without contacting Microsoft', async () => {
    window.sessionStorage.setItem(OWNER, person);
    const auth = createUserAuth(settings);
    await expect(auth.restore(fabricUser)).resolves.toMatchObject({ id: 'home-1' });
    expect(msal.instance.ssoSilent).not.toHaveBeenCalled();
    expect(msal.instance.clearCache).not.toHaveBeenCalled();
    expect(msal.instance.acquireTokenRedirect).not.toHaveBeenCalled();
  });

  it('recognizes the cached person by any of their sign-in names when it was cached before the hint was recorded', async () => {
    const byEmail = { ...info, username: 'test.user_example.com#EXT#@tenant.onmicrosoft.com', idTokenClaims: { email: 'Test.User@example.com' } };
    msal.instance.getActiveAccount.mockReturnValue(byEmail);
    const auth = createUserAuth(settings);
    await expect(auth.restore(fabricUser)).resolves.toMatchObject({ id: 'home-1' });
    expect(msal.instance.ssoSilent).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem(OWNER)).toBe(person);
  });

  it('trusts the person it was signed in for even when the Fabric e-mail is not one of the account names', async () => {
    window.sessionStorage.setItem(OWNER, 'alias@example.com');
    const auth = createUserAuth(settings);
    await expect(auth.restore('ALIAS@example.com')).resolves.toMatchObject({ id: 'home-1' });
    expect(msal.instance.ssoSilent).not.toHaveBeenCalled();
  });

  it('never reuses another Fabric user\'s Microsoft account: it clears it and signs the new person in', async () => {
    window.sessionStorage.setItem(OWNER, 'previous.user@example.com');
    const next = { homeAccountId: 'home-2', name: 'Next User', username: 'next.user@example.com' };
    msal.instance.ssoSilent.mockResolvedValue({ account: next, accessToken: jwt });
    const auth = createUserAuth(settings);
    await expect(auth.restore('next.user@example.com')).resolves.toEqual({ id: 'home-2', name: 'Next User', username: 'next.user@example.com' });
    expect(msal.instance.clearCache).toHaveBeenCalledWith({ account: info });
    expect(msal.instance.ssoSilent).toHaveBeenCalledWith({ scopes: settings.scopes, loginHint: 'next.user@example.com' });
    expect(window.sessionStorage.getItem(OWNER)).toBe('next.user@example.com');
  });

  it('clears an account cached before the hint was recorded when it is not the hinted person', async () => {
    msal.instance.ssoSilent.mockRejectedValue(interaction());
    await inAFrame(async () => {
      const auth = createUserAuth(settings);
      await expect(auth.restore('someone.else@example.com')).resolves.toBeUndefined();
      expect(msal.instance.clearCache).toHaveBeenCalledWith({ account: info });
      expect(msal.instance.setActiveAccount).toHaveBeenCalledWith(null);
      expect(auth.account()).toBeUndefined();
    });
  });

  it('keeps the cached account when the app knows no Fabric account to compare it with', async () => {
    const auth = createUserAuth(settings);
    await expect(auth.restore()).resolves.toMatchObject({ id: 'home-1' });
    expect(msal.instance.ssoSilent).not.toHaveBeenCalled();
    expect(msal.instance.clearCache).not.toHaveBeenCalled();
  });

  it('never guesses an account when there is no hint', async () => {
    nothingCached();
    await expect(createUserAuth(settings).restore()).resolves.toBeUndefined();
    await expect(createUserAuth(settings).restore('   ')).resolves.toBeUndefined();
    expect(msal.instance.ssoSilent).not.toHaveBeenCalled();
    expect(msal.instance.acquireTokenRedirect).not.toHaveBeenCalled();
  });

  it.each([
    ['needs consent', () => interaction()],
    ['has no Microsoft session', () => failure('login_required')],
    ['is blocked by the browser', () => failure('timed_out')],
    ['fails in a way MSAL has no code for', () => new Error(`${jwt} should never be shown`)],
  ])('sends the page to Microsoft, without showing an error, when the hidden request %s', async (_reason, error) => {
    nothingCached();
    msal.instance.ssoSilent.mockRejectedValue(error());
    const auth = createUserAuth(settings);
    void auth.restore(fabricUser).catch(() => undefined);
    await wentToMicrosoft({ scopes: settings.scopes, redirectUri: window.location.origin, loginHint: person });
    expect(auth.account()).toBeUndefined();
    expect(window.sessionStorage.getItem(OWNER)).toBe(person);
    expect(window.sessionStorage.getItem(REDIRECTED)).toMatch(/^\d+$/);
    expect(msal.instance.setActiveAccount).not.toHaveBeenCalled();
  });

  it.each([
    ['needs consent', () => interaction()],
    ['is blocked by the browser', () => failure('timed_out')],
  ])('inside a frame it resolves to nothing, without an error or a redirect, when the hidden request %s', async (_reason, error) => {
    nothingCached();
    msal.instance.ssoSilent.mockRejectedValue(error());
    await inAFrame(async () => {
      const auth = createUserAuth(settings);
      await expect(auth.restore(fabricUser)).resolves.toBeUndefined();
      expect(auth.account()).toBeUndefined();
    });
    expect(msal.instance.acquireTokenRedirect).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem(OWNER)).toBeNull();
    expect(window.sessionStorage.getItem(REDIRECTED)).toBeNull();
  });

  it('asks Microsoft only once per person, however often the app asks again', async () => {
    nothingCached();
    msal.instance.ssoSilent.mockRejectedValue(interaction());
    await inAFrame(async () => {
      const auth = createUserAuth(settings);
      await Promise.all([auth.restore(fabricUser), auth.restore(fabricUser)]);
      await auth.restore(fabricUser);
      expect(msal.instance.ssoSilent).toHaveBeenCalledTimes(1);
      await auth.restore('another.person@example.com');
      expect(msal.instance.ssoSilent).toHaveBeenCalledTimes(2);
    });
  });

  it('survives a hidden request that fails before it even starts', async () => {
    nothingCached();
    msal.instance.ssoSilent.mockImplementation(() => { throw failure('silent_sso_error'); });
    await inAFrame(async () => {
      await expect(createUserAuth(settings).restore(fabricUser)).resolves.toBeUndefined();
    });
  });

  it('sends the page to Microsoft once even when the app asks twice at the same time', async () => {
    nothingCached();
    msal.instance.ssoSilent.mockRejectedValue(interaction());
    const auth = createUserAuth(settings);
    void auth.restore(fabricUser).catch(() => undefined);
    void auth.restore(` ${fabricUser}`).catch(() => undefined);
    await vi.waitFor(() => expect(msal.instance.acquireTokenRedirect).toHaveBeenCalled());
    expect(msal.instance.acquireTokenRedirect).toHaveBeenCalledTimes(1);
  });

  it('reports a refusal Microsoft sent the page back with once, and does not send the page away again straight after', async () => {
    nothingCached();
    msal.instance.ssoSilent.mockRejectedValue(interaction());
    msal.instance.handleRedirectPromise.mockRejectedValueOnce(failure('access_denied', 'AADSTS65004: User declined to consent to access the app.'));
    window.sessionStorage.setItem(REDIRECTED, String(Date.now()));
    const auth = createUserAuth(settings);
    await expect(auth.restore(fabricUser)).rejects.toMatchObject({ message: expect.stringContaining('were declined') });
    await expect(auth.restore(fabricUser)).rejects.toMatchObject({ message: NOT_FINISHED });
    expect(msal.instance.acquireTokenRedirect).not.toHaveBeenCalled();
  });

  it('keeps the account it already has when Microsoft refused a later request, and still does not loop', async () => {
    msal.instance.handleRedirectPromise.mockRejectedValueOnce(failure('access_denied', 'AADSTS65004: User declined to consent to access the app.'));
    msal.instance.acquireTokenSilent.mockRejectedValue(interaction());
    window.sessionStorage.setItem(OWNER, person);
    window.sessionStorage.setItem(REDIRECTED, String(Date.now()));
    const auth = createUserAuth(settings);
    await expect(auth.restore(fabricUser)).resolves.toMatchObject({ id: 'home-1' });
    await expect(auth.getToken(settings.scopes)).rejects.toMatchObject({ message: NOT_FINISHED });
    expect(msal.instance.acquireTokenRedirect).not.toHaveBeenCalled();
  });

  it('sends the page away again once the waiting time has passed', async () => {
    nothingCached();
    msal.instance.ssoSilent.mockRejectedValue(interaction());
    window.sessionStorage.setItem(REDIRECTED, String(Date.now() - 6 * 60_000));
    void createUserAuth(settings).restore(fabricUser).catch(() => undefined);
    await wentToMicrosoft({ scopes: settings.scopes, redirectUri: window.location.origin, loginHint: person });
  });

  it('forgets the waiting time as soon as Microsoft has signed the person in', async () => {
    window.sessionStorage.setItem(REDIRECTED, String(Date.now()));
    msal.instance.handleRedirectPromise.mockResolvedValueOnce({ account: info, accessToken: jwt });
    await createUserAuth(settings).restore(fabricUser);
    expect(window.sessionStorage.getItem(REDIRECTED)).toBeNull();
    window.sessionStorage.setItem(REDIRECTED, String(Date.now()));
    await createUserAuth(settings).getToken(settings.scopes);
    expect(window.sessionStorage.getItem(REDIRECTED)).toBeNull();
  });

  it('never mistakes an explicit sign-in for a loop, and names the person so nothing has to be typed or chosen', async () => {
    window.sessionStorage.setItem(REDIRECTED, String(Date.now()));
    const auth = createUserAuth(settings);
    void auth.signIn(` ${fabricUser}`).catch(() => undefined);
    await wentToMicrosoft({ scopes: settings.scopes, redirectUri: window.location.origin, loginHint: person });
    expect(window.sessionStorage.getItem(OWNER)).toBe(person);
  });

  it('lets Microsoft ask which account to use only when there is no Fabric account to name', async () => {
    const auth = createUserAuth(settings);
    void auth.signIn().catch(() => undefined);
    await wentToMicrosoft({ scopes: settings.scopes, redirectUri: window.location.origin, prompt: 'select_account' });
  });

  it('will not leave the page when it cannot remember that it did, which could otherwise loop', async () => {
    const getItem = vi.spyOn(Storage.prototype, 'getItem').mockReturnValue(null);
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => undefined);
    const auth = createUserAuth(settings);
    await expect(auth.signIn(fabricUser)).rejects.toMatchObject({ message: STORAGE_BLOCKED });
    expect(msal.instance.acquireTokenRedirect).not.toHaveBeenCalled();
    getItem.mockRestore();
  });

  it('keeps working when the browser blocks session storage inside a frame', async () => {
    nothingCached();
    const blocked = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new DOMException('blocked', 'SecurityError'); });
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('blocked', 'SecurityError'); });
    try {
      await inAFrame(async () => {
        const auth = createUserAuth(settings);
        await expect(auth.restore(fabricUser)).resolves.toMatchObject({ id: 'home-1' });
        msal.instance.getActiveAccount.mockReturnValue(info);
        await expect(auth.getToken(settings.scopes)).resolves.toBe('silent-token');
      });
    } finally {
      blocked.mockRestore();
      write.mockRestore();
    }
  });
});

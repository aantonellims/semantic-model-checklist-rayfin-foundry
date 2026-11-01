import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createUserAuth, REDIRECT_PATH, RELAY_PATH, type AuthSettings } from '@/auth';

const msal = vi.hoisted(() => {
  class InteractionRequiredAuthError extends Error {
    errorCode = 'interaction_required';
  }
  return {
    configs: [] as unknown[],
    InteractionRequiredAuthError,
    instance: {
      initialize: vi.fn(), handleRedirectPromise: vi.fn(), loginPopup: vi.fn(), acquireTokenSilent: vi.fn(), acquireTokenPopup: vi.fn(), ssoSilent: vi.fn(),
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
const jwt = 'eyJhbGciOiJSUzI1NiJ9.eyJzdWIiOiJzZWNyZXQifQ.c2lnbmF0dXJl';
const interaction = () => new msal.InteractionRequiredAuthError();
const failure = (errorCode: string, errorMessage = '') => Object.assign(new Error(`${jwt} should never be shown`), { errorCode, errorMessage });

beforeEach(() => {
  vi.resetAllMocks();
  window.sessionStorage.clear();
  msal.configs.length = 0;
  msal.instance.initialize.mockResolvedValue(undefined);
  msal.instance.handleRedirectPromise.mockResolvedValue(null);
  msal.instance.getActiveAccount.mockReturnValue(info);
  msal.instance.getAllAccounts.mockReturnValue([info]);
  msal.instance.loginPopup.mockResolvedValue({ account: info, accessToken: jwt });
  msal.instance.ssoSilent.mockResolvedValue({ account: info, accessToken: jwt });
  msal.instance.acquireTokenSilent.mockResolvedValue({ account: info, accessToken: 'silent-token' });
  msal.instance.acquireTokenPopup.mockResolvedValue({ account: info, accessToken: 'popup-token' });
  msal.instance.clearCache.mockResolvedValue(undefined);
});
afterEach(() => vi.restoreAllMocks());

describe('Microsoft sign-in wrapper', () => {
  it('configures a single-page app that caches only in session storage and never logs', async () => {
    const auth = createUserAuth(settings);
    await auth.restore();
    expect(msal.configs).toHaveLength(1);
    expect(msal.configs[0]).toEqual({
      auth: { clientId: settings.clientId, authority: settings.authority, redirectUri: `${window.location.origin}${REDIRECT_PATH}` },
      cache: { cacheLocation: 'sessionStorage' },
      system: { popupBridgeTimeout: 300_000, loggerOptions: { loggerCallback: expect.any(Function), piiLoggingEnabled: false } },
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
    await expect(auth.restore()).resolves.toEqual({ id: 'home-1', name: 'Test User', username: 'test.user@example.com' });
    expect(msal.instance.initialize).toHaveBeenCalledTimes(2);
  });

  it('restores the account cached for this tab and makes it the active account', async () => {
    msal.instance.getActiveAccount.mockReturnValue(null);
    const auth = createUserAuth(settings);
    expect(auth.account()).toBeUndefined();
    await expect(auth.restore()).resolves.toEqual({ id: 'home-1', name: 'Test User', username: 'test.user@example.com' });
    expect(msal.instance.setActiveAccount).toHaveBeenCalledWith(info);
    expect(auth.account()?.name).toBe('Test User');
  });

  it('has no account when nothing is cached, and falls back to the username when the account has no name', async () => {
    msal.instance.getActiveAccount.mockReturnValue(null);
    msal.instance.getAllAccounts.mockReturnValue([]);
    const auth = createUserAuth(settings);
    await expect(auth.restore()).resolves.toBeUndefined();
    msal.instance.loginPopup.mockResolvedValue({ account: { ...info, name: ' ' }, accessToken: jwt });
    await expect(auth.signIn()).resolves.toMatchObject({ name: 'test.user@example.com' });
  });

  it('signs in with a pop-up for the base scopes only and returns just the account', async () => {
    const auth = createUserAuth(settings);
    const account = await auth.signIn();
    expect(msal.instance.loginPopup).toHaveBeenCalledWith({ scopes: settings.scopes, prompt: 'select_account' });
    expect(msal.instance.setActiveAccount).toHaveBeenCalledWith(info);
    expect(account).toEqual({ id: 'home-1', name: 'Test User', username: 'test.user@example.com' });
    expect(JSON.stringify(account)).not.toContain(jwt);
    expect(auth.account()).toEqual(account);
  });

  it('returns a silent token without opening a pop-up when none is needed', async () => {
    const auth = createUserAuth(settings);
    await expect(auth.getToken(settings.scopes)).resolves.toBe('silent-token');
    expect(msal.instance.acquireTokenSilent).toHaveBeenCalledWith({ scopes: settings.scopes, account: info });
    expect(msal.instance.acquireTokenPopup).not.toHaveBeenCalled();
  });

  it('removes duplicate scopes and can force a refresh', async () => {
    const auth = createUserAuth(settings);
    await auth.getToken([...settings.scopes, ...settings.scopes, ...settings.approvalScopes], { forceRefresh: true });
    expect(msal.instance.acquireTokenSilent).toHaveBeenCalledWith({ scopes: [...settings.scopes, ...settings.approvalScopes], account: info, forceRefresh: true });
  });

  it('asks for consent in a pop-up only when interaction is required, for the same scopes and account', async () => {
    msal.instance.acquireTokenSilent.mockRejectedValue(interaction());
    const auth = createUserAuth(settings);
    const scopes = [...settings.scopes, ...settings.approvalScopes];
    await expect(auth.getToken(scopes)).resolves.toBe('popup-token');
    expect(msal.instance.acquireTokenSilent).toHaveBeenCalledTimes(1);
    expect(msal.instance.acquireTokenPopup).toHaveBeenCalledWith({ scopes, account: info });
  });

  it('does not open a pop-up for other failures and explains them without leaking details', async () => {
    msal.instance.acquireTokenSilent.mockRejectedValue(failure('no_network_connectivity'));
    const auth = createUserAuth(settings);
    const error = await auth.getToken(settings.scopes).catch((reason: Error) => reason);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('Microsoft sign-in could not reach Microsoft. Check your network connection and try again.');
    expect(msal.instance.acquireTokenPopup).not.toHaveBeenCalled();
  });

  it('asks the user to sign in first when there is no account', async () => {
    msal.instance.getActiveAccount.mockReturnValue(null);
    msal.instance.getAllAccounts.mockReturnValue([]);
    const auth = createUserAuth(settings);
    await expect(auth.getToken(settings.scopes)).rejects.toThrow('Sign in with Microsoft first.');
    expect(msal.instance.acquireTokenSilent).not.toHaveBeenCalled();
  });

  it('rejects a token that was issued to a different account than the one signed in', async () => {
    msal.instance.acquireTokenSilent.mockRejectedValue(interaction());
    msal.instance.acquireTokenPopup.mockResolvedValue({ account: { ...info, homeAccountId: 'someone-else' }, accessToken: 'other-token' });
    const auth = createUserAuth(settings);
    await expect(auth.getToken(settings.scopes)).rejects.toThrow(/different account/);
  });

  it('opens one pop-up at a time and lets a waiting request reuse what the first one granted', async () => {
    let consented = false;
    let release!: () => void;
    const consent = new Promise<void>((resolve) => { release = resolve; });
    msal.instance.acquireTokenSilent.mockImplementation(async () => {
      if (!consented) throw interaction();
      return { account: info, accessToken: 'silent-token' };
    });
    msal.instance.acquireTokenPopup.mockImplementation(async () => {
      await consent;
      consented = true;
      return { account: info, accessToken: 'popup-token' };
    });
    const auth = createUserAuth(settings);
    const first = auth.getToken(settings.scopes);
    const second = auth.getToken(settings.scopes);
    await vi.waitFor(() => expect(msal.instance.acquireTokenPopup).toHaveBeenCalledTimes(1));
    release();
    await expect(first).resolves.toBe('popup-token');
    await expect(second).resolves.toBe('silent-token');
    expect(msal.instance.acquireTokenPopup).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['user_cancelled', '', 'Microsoft sign-in was cancelled.'],
    ['popup_window_error', '', 'The Microsoft sign-in window was blocked. Allow pop-ups for this site, then try again.'],
    ['interaction_in_progress', '', 'Another Microsoft sign-in window is still open. Finish or close it, then try again.'],
    ['timed_out', '', 'Microsoft sign-in did not finish. Close any open sign-in window and try again. If it keeps happening, ask the app owner to check the sign-in app registration and its redirect URI.'],
    ['block_nested_popups', '', 'Microsoft sign-in cannot open from inside an embedded frame. Open this app in its own browser tab and try again.'],
    ['invalid_grant', 'AADSTS65001: The user or administrator has not consented to use the application.', 'Microsoft sign-in needs your consent for this app. Approve it in the sign-in window, or ask your Microsoft Entra administrator to grant it.'],
    ['access_denied', 'AADSTS90094: Admin approval required.', 'Your Microsoft Entra administrator must approve this app before you can sign in. Ask them to grant consent for the sign-in app.'],
    ['invalid_request', 'AADSTS50011: The redirect URI does not match.', 'The sign-in app registration does not list this page as a redirect URI. Ask the app owner to check the sign-in app registration.'],
  ])('explains the %s error in plain words', async (code, detail, expected) => {
    msal.instance.loginPopup.mockRejectedValue(failure(code, detail));
    await expect(createUserAuth(settings).signIn()).rejects.toMatchObject({ message: expected });
  });

  it('names an unknown error by its codes only, never by its text', async () => {
    msal.instance.loginPopup.mockRejectedValue(failure('brand_new_error', `AADSTS999999: ${jwt}`));
    const error = await createUserAuth(settings).signIn().catch((reason: Error) => reason);
    expect((error as Error).message).toBe('Microsoft sign-in failed (AADSTS999999, brand_new_error). Try again. Ask the app owner to check the sign-in app registration.');
    expect((error as Error).message).not.toContain('eyJ');
  });

  it('explains that the sign-in window may be blocked when it never answers from inside an embedded frame', async () => {
    vi.stubGlobal('top', {});
    try {
      expect(window.self).not.toBe(window.top);
      msal.instance.loginPopup.mockRejectedValue(failure('timed_out'));
      await expect(createUserAuth(settings).signIn()).rejects.toMatchObject({
        message: 'Microsoft sign-in did not finish from inside Fabric. Allow pop-ups for this site and try again, or open this app in its own browser tab.',
      });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('points to a separate browser tab when the sign-in window cannot be opened from a frame at all', async () => {
    msal.instance.loginPopup.mockRejectedValue(failure('popup_relay_unsupported_flow'));
    await expect(createUserAuth(settings).signIn()).rejects.toMatchObject({
      message: 'Microsoft sign-in cannot open from inside an embedded frame. Open this app in its own browser tab and try again.',
    });
  });

  it('lets the sign-in window answer through this app\'s own relay page, only when the app is shown inside a frame', async () => {
    createUserAuth(settings);
    expect(msal.configs[0]).not.toHaveProperty('auth.popupRelayUri');
    vi.stubGlobal('top', {});
    try {
      createUserAuth(settings);
      createUserAuth(settings, { relayUri: '/other-relay.html' });
    } finally {
      vi.unstubAllGlobals();
    }
    expect(RELAY_PATH).toBe('/relay.html');
    expect(msal.configs[1]).toMatchObject({ auth: { popupRelayUri: '/relay.html', redirectUri: `${window.location.origin}${REDIRECT_PATH}` } });
    expect(msal.configs[2]).toMatchObject({ auth: { popupRelayUri: '/other-relay.html' } });
  });

  it('removes only this app\'s tokens when signing out, and does not end the Microsoft session', async () => {
    const auth = createUserAuth(settings);
    await auth.restore();
    await auth.signOut();
    expect(msal.instance.clearCache).toHaveBeenCalledWith({ account: info });
    expect(msal.instance.setActiveAccount).toHaveBeenLastCalledWith(null);
    expect(auth.account()).toBeUndefined();
  });

  it('never logs a token, even when sign-in and token requests fail', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((method) => vi.spyOn(console, method).mockImplementation(() => undefined));
    const auth = createUserAuth(settings);
    await auth.signIn();
    await auth.getToken(settings.scopes);
    msal.instance.acquireTokenSilent.mockRejectedValue(failure('invalid_grant', `AADSTS70000: ${jwt}`));
    await auth.getToken(settings.scopes).catch(() => undefined);
    msal.instance.loginPopup.mockRejectedValue(failure('invalid_client', jwt));
    await auth.signIn().catch(() => undefined);
    expect(JSON.stringify(spies.flatMap((spy) => spy.mock.calls))).not.toContain('eyJ');
    expect(JSON.stringify(spies.flatMap((spy) => spy.mock.calls))).not.toContain('silent-token');
  });
});

describe('automatic sign-in as the Fabric account', () => {
  const owner = 'smc.signin.owner';
  const signedOut = 'smc.signin.signed-out';
  const fabricUser = 'Test.User@Example.com';
  const nothingCached = () => {
    msal.instance.getActiveAccount.mockReturnValue(null);
    msal.instance.getAllAccounts.mockReturnValue([]);
  };

  it('asks Microsoft, without a window, to sign in the hinted person when nothing is cached, and remembers who it was for', async () => {
    nothingCached();
    const auth = createUserAuth(settings);
    await expect(auth.restore(` ${fabricUser} `)).resolves.toEqual({ id: 'home-1', name: 'Test User', username: 'test.user@example.com' });
    expect(msal.instance.ssoSilent).toHaveBeenCalledWith({ scopes: settings.scopes, loginHint: 'test.user@example.com' });
    expect(msal.instance.loginPopup).not.toHaveBeenCalled();
    expect(msal.instance.setActiveAccount).toHaveBeenCalledWith(info);
    expect(window.sessionStorage.getItem(owner)).toBe('test.user@example.com');
    expect(auth.account()?.name).toBe('Test User');
  });

  it('reuses the account cached for the same person without contacting Microsoft', async () => {
    window.sessionStorage.setItem(owner, 'test.user@example.com');
    const auth = createUserAuth(settings);
    await expect(auth.restore(fabricUser)).resolves.toMatchObject({ id: 'home-1' });
    expect(msal.instance.ssoSilent).not.toHaveBeenCalled();
    expect(msal.instance.clearCache).not.toHaveBeenCalled();
  });

  it('recognizes the cached person by any of their sign-in names when it was cached before the hint was recorded', async () => {
    const byEmail = { ...info, username: 'test.user_example.com#EXT#@tenant.onmicrosoft.com', idTokenClaims: { email: 'Test.User@example.com' } };
    msal.instance.getActiveAccount.mockReturnValue(byEmail);
    const auth = createUserAuth(settings);
    await expect(auth.restore(fabricUser)).resolves.toMatchObject({ id: 'home-1' });
    expect(msal.instance.ssoSilent).not.toHaveBeenCalled();
    expect(window.sessionStorage.getItem(owner)).toBe('test.user@example.com');
  });

  it('trusts the person it was signed in for even when the Fabric e-mail is not one of the account names', async () => {
    window.sessionStorage.setItem(owner, 'alias@example.com');
    const auth = createUserAuth(settings);
    await expect(auth.restore('ALIAS@example.com')).resolves.toMatchObject({ id: 'home-1' });
    expect(msal.instance.ssoSilent).not.toHaveBeenCalled();
  });

  it('never reuses another Fabric user\'s Microsoft account: it clears it and signs the new person in', async () => {
    window.sessionStorage.setItem(owner, 'previous.user@example.com');
    const next = { homeAccountId: 'home-2', name: 'Next User', username: 'next.user@example.com' };
    msal.instance.ssoSilent.mockResolvedValue({ account: next, accessToken: jwt });
    const auth = createUserAuth(settings);
    await expect(auth.restore('next.user@example.com')).resolves.toEqual({ id: 'home-2', name: 'Next User', username: 'next.user@example.com' });
    expect(msal.instance.clearCache).toHaveBeenCalledWith({ account: info });
    expect(msal.instance.ssoSilent).toHaveBeenCalledWith({ scopes: settings.scopes, loginHint: 'next.user@example.com' });
    expect(window.sessionStorage.getItem(owner)).toBe('next.user@example.com');
  });

  it('clears an account cached before the hint was recorded when it is not the hinted person', async () => {
    msal.instance.ssoSilent.mockRejectedValue(interaction());
    const auth = createUserAuth(settings);
    await expect(auth.restore('someone.else@example.com')).resolves.toBeUndefined();
    expect(msal.instance.clearCache).toHaveBeenCalledWith({ account: info });
    expect(msal.instance.setActiveAccount).toHaveBeenCalledWith(null);
    expect(auth.account()).toBeUndefined();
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
  });

  it.each([
    ['needs consent', () => interaction()],
    ['has no Microsoft session', () => failure('login_required')],
    ['is blocked by the browser', () => failure('timed_out')],
    ['fails in a way MSAL has no code for', () => new Error(`${jwt} should never be shown`)],
  ])('resolves to nothing, without an error, when the hidden request %s', async (_reason, error) => {
    nothingCached();
    msal.instance.ssoSilent.mockRejectedValue(error());
    const auth = createUserAuth(settings);
    await expect(auth.restore(fabricUser)).resolves.toBeUndefined();
    expect(auth.account()).toBeUndefined();
    expect(window.sessionStorage.getItem(owner)).toBeNull();
    expect(msal.instance.setActiveAccount).not.toHaveBeenCalled();
  });

  it('asks Microsoft only once per person, however often the app asks again', async () => {
    nothingCached();
    msal.instance.ssoSilent.mockRejectedValue(interaction());
    const auth = createUserAuth(settings);
    await Promise.all([auth.restore(fabricUser), auth.restore(fabricUser)]);
    await auth.restore(fabricUser);
    expect(msal.instance.ssoSilent).toHaveBeenCalledTimes(1);
    await auth.restore('another.person@example.com');
    expect(msal.instance.ssoSilent).toHaveBeenCalledTimes(2);
  });

  it('survives a hidden request that fails before it even starts', async () => {
    nothingCached();
    msal.instance.ssoSilent.mockImplementation(() => { throw failure('silent_sso_error'); });
    await expect(createUserAuth(settings).restore(fabricUser)).resolves.toBeUndefined();
  });

  it('signs in with a pop-up that already knows the account, so nothing has to be typed or chosen', async () => {
    const auth = createUserAuth(settings);
    await auth.signIn(` ${fabricUser}`);
    expect(msal.instance.loginPopup).toHaveBeenCalledWith({ scopes: settings.scopes, loginHint: 'test.user@example.com' });
    expect(window.sessionStorage.getItem(owner)).toBe('test.user@example.com');
  });

  it('does not sign the user straight back in after a deliberate sign-out, until they sign in again', async () => {
    const auth = createUserAuth(settings);
    await auth.restore(fabricUser);
    await auth.signOut();
    expect(window.sessionStorage.getItem(signedOut)).toBe('1');
    expect(window.sessionStorage.getItem(owner)).toBeNull();
    nothingCached();
    await expect(auth.restore(fabricUser)).resolves.toBeUndefined();
    await expect(createUserAuth(settings).restore(fabricUser)).resolves.toBeUndefined();
    expect(msal.instance.ssoSilent).not.toHaveBeenCalled();
    await auth.signIn(fabricUser);
    expect(window.sessionStorage.getItem(signedOut)).toBeNull();
  });

  it('keeps working when the browser blocks session storage inside a frame', async () => {
    nothingCached();
    const blocked = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new DOMException('blocked', 'SecurityError'); });
    const write = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new DOMException('blocked', 'SecurityError'); });
    try {
      const auth = createUserAuth(settings);
      await expect(auth.restore(fabricUser)).resolves.toMatchObject({ id: 'home-1' });
      await expect(auth.signIn(fabricUser)).resolves.toMatchObject({ id: 'home-1' });
    } finally {
      blocked.mockRestore();
      write.mockRestore();
    }
  });
});

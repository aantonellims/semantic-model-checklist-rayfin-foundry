import { describe, expect, it, vi } from 'vitest';
import { createUserAuth, type AuthSettings } from '@/auth';

// These run against the real @azure/msal-browser (nothing is mocked) to prove the wrapper's configuration and calls are accepted.
// Interactive pop-up sign-in and consent cannot be exercised here.
const settings: AuthSettings = {
  clientId: '00000000-0000-0000-0000-000000000900', tenantId: '00000000-0000-0000-0000-000000000901',
  authority: 'https://login.microsoftonline.com/00000000-0000-0000-0000-000000000901',
  scopes: ['https://analysis.windows.net/powerbi/api/Workspace.Read.All'], dataAgentScopes: [], approvalScopes: [],
};

describe('wrapper with the real MSAL library', () => {
  it('starts, restores no account, refuses a token without an account and signs out cleanly', async () => {
    const auth = createUserAuth(settings);
    await expect(auth.restore()).resolves.toBeUndefined();
    await expect(auth.getToken(settings.scopes)).rejects.toMatchObject({ message: 'Sign in with Microsoft first.' });
    await expect(auth.signOut()).resolves.toBeUndefined();
    expect(auth.account()).toBeUndefined();
  });

  it('accepts the popup relay page configuration when the app is shown inside a frame', async () => {
    vi.stubGlobal('top', {});
    try {
      const auth = createUserAuth(settings);
      await expect(auth.restore()).resolves.toBeUndefined();
      await expect(auth.getToken(settings.scopes)).rejects.toMatchObject({ message: 'Sign in with Microsoft first.' });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('shows the fallback message on the redirect page when no sign-in response is present', async () => {
    document.body.innerHTML = '';
    await import('./redirect');
    await expect.poll(() => document.body.textContent).toBe('Microsoft sign-in could not be completed. Close this window and try again.');
  });
});

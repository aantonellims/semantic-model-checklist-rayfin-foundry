import { beforeEach, describe, expect, it, vi } from 'vitest';

const bridge = vi.hoisted(() => ({ broadcastResponseToMainFrame: vi.fn() }));
vi.mock('@azure/msal-browser/redirect-bridge', () => bridge);

beforeEach(() => {
  vi.resetModules();
  bridge.broadcastResponseToMainFrame.mockReset();
  document.body.innerHTML = '';
});

describe('Microsoft sign-in redirect page', () => {
  it('hands the sign-in response to the app window and renders nothing', async () => {
    bridge.broadcastResponseToMainFrame.mockResolvedValue(undefined);
    await import('./redirect');
    expect(bridge.broadcastResponseToMainFrame).toHaveBeenCalledTimes(1);
    expect(document.body.textContent).toBe('');
  });

  it('tells the user to close the window when the response cannot be relayed, without echoing the error', async () => {
    bridge.broadcastResponseToMainFrame.mockRejectedValue(new Error('code=secret-authorization-code'));
    await import('./redirect');
    await vi.waitFor(() => expect(document.body.textContent).toBe('Microsoft sign-in could not be completed. Close this window and try again.'));
    expect(document.body.textContent).not.toContain('secret-authorization-code');
  });
});

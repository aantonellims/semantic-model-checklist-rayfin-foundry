import { beforeEach, describe, expect, it, vi } from 'vitest';

const relay = vi.hoisted(() => ({ runPopupRelay: vi.fn() }));
vi.mock('@azure/msal-browser/popup-relay', () => relay);

beforeEach(() => {
  vi.resetModules();
  relay.runPopupRelay.mockReset();
  document.body.innerHTML = '<button id="continue" type="button">Continue</button><p id="status"></p>';
});

const continueButton = () => document.getElementById('continue') as HTMLButtonElement;
const status = () => document.getElementById('status')?.textContent;

describe('Microsoft sign-in relay page', () => {
  it('opens nothing until the user clicks Continue, and then only a Microsoft sign-in host', async () => {
    await import('./relay');
    expect(relay.runPopupRelay).not.toHaveBeenCalled();
    continueButton().click();
    expect(relay.runPopupRelay).toHaveBeenCalledTimes(1);
    expect(relay.runPopupRelay).toHaveBeenCalledWith({
      allowedAuthorityOrigins: ['https://login.microsoftonline.com', 'https://login.microsoftonline.us', 'https://login.partner.microsoftonline.cn'],
    });
    expect(continueButton().disabled).toBe(true);
    expect(status()).toBe('Finish signing in in the Microsoft window.');
  });

  it('says the page only works when the app opens it, without echoing what went wrong', async () => {
    relay.runPopupRelay.mockImplementation(() => { throw new Error('req={"url":"https://evil.example/secret"}'); });
    await import('./relay');
    continueButton().click();
    expect(status()).toBe('This page only works when the app opens it. Close this window and sign in again from the app.');
    expect(document.body.textContent).not.toContain('evil.example');
  });

  it('does nothing when the page is opened without its buttons', async () => {
    document.body.innerHTML = '';
    await expect(import('./relay')).resolves.toBeDefined();
    expect(relay.runPopupRelay).not.toHaveBeenCalled();
  });
});

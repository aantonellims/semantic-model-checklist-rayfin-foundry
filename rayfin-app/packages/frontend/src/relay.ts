import { runPopupRelay } from '@azure/msal-browser/popup-relay';

// Microsoft Entra sign-in hosts for the public, US government and China clouds; the relay opens nothing else.
const SIGN_IN_ORIGINS = ['https://login.microsoftonline.com', 'https://login.microsoftonline.us', 'https://login.partner.microsoftonline.cn'];

const button = document.getElementById('continue');
const status = document.getElementById('status');

// The app opens this page from inside the Fabric frame. The Microsoft window is opened on a click here so browsers do not block it,
// and the answer is handed back to the app window; no token ever passes through this page.
button?.addEventListener('click', () => {
  button.setAttribute('disabled', '');
  try {
    runPopupRelay({ allowedAuthorityOrigins: SIGN_IN_ORIGINS });
    if (status) status.textContent = 'Finish signing in in the Microsoft window.';
  } catch {
    if (status) status.textContent = 'This page only works when the app opens it. Close this window and sign in again from the app.';
  }
});

import { broadcastResponseToMainFrame } from '@azure/msal-browser/redirect-bridge';

// This page only hands the Microsoft sign-in response to the app window and closes; it never renders app content.
broadcastResponseToMainFrame().catch(() => {
  document.body.textContent = 'Microsoft sign-in could not be completed. Close this window and try again.';
});

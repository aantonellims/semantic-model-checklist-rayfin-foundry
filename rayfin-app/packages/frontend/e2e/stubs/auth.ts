// Stands in for src/auth.ts when the app runs in the local end-to-end rig (scripts/e2e.mjs). The rig serves the person who is signed in to the Azure CLI,
// and hands out the access token of that session: there is no Microsoft sign-in page to go through. Nothing else of the app is replaced.

export type AuthSettings = {
  clientId: string; tenantId: string; authority: string;
  scopes: string[]; dataAgentScopes: string[]; approvalScopes: string[];
};
export type UserAccount = { id: string; name: string; username: string };
export type TokenOptions = { forceRefresh?: boolean };

export interface UserAuth {
  restore(hint?: string): Promise<UserAccount | undefined>;
  signIn(hint?: string): Promise<never>;
  account(): UserAccount | undefined;
  getToken(scopes: string[], options?: TokenOptions): Promise<string>;
}

export const REDIRECT_PATH = '/redirect.html';

async function rigText(path: string): Promise<string> {
  const response = await fetch(path, { cache: 'no-store' });
  if (!response.ok) throw new Error(`The end-to-end rig answered HTTP ${response.status} for ${path.split('?')[0]}.`);
  return response.text();
}

export const createUserAuth: (settings: AuthSettings) => UserAuth = () => {
  let current: UserAccount | undefined;
  return {
    async restore() {
      current = JSON.parse(await rigText('/__e2e/whoami')) as UserAccount;
      return current;
    },
    async signIn() {
      throw new Error('The end-to-end rig has no sign-in page: the account of the Azure CLI is used.');
    },
    account: () => current,
    getToken: () => rigText('/__e2e/token'),
  };
};

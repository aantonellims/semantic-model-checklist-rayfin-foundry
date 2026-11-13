// Stands in for src/services/rayfin-auth.service.ts when the app runs in the local end-to-end rig (scripts/e2e.mjs): the Fabric sign-in is replaced by a
// session that is always there. The Rayfin client, its configuration (/rayfin.config.json) and every function call are the real ones.

import type { OpaqueSession } from '@microsoft/rayfin-auth';

export type AuthConfig =
  | { readonly kind: 'ready' }
  | { readonly kind: 'not-deployed' }
  | { readonly kind: 'incomplete'; readonly missing: readonly string[] }
  | { readonly kind: 'config-error'; readonly message: string };

export interface IAuthService {
  readonly config: AuthConfig;
  readonly canSignIn: boolean;
  resolveSession(): Promise<OpaqueSession | null>;
  signIn(): Promise<OpaqueSession>;
  onSessionChange?(listener: (session: OpaqueSession | null) => void): () => void;
}

async function session(): Promise<OpaqueSession> {
  const account = await (await fetch('/__e2e/whoami', { cache: 'no-store' })).json() as { username?: string };
  return { isAuthenticated: true, isAnonymous: false, user: { email: account.username } } as unknown as OpaqueSession;
}

export async function bootstrapAuth(): Promise<IAuthService> {
  return {
    config: { kind: 'ready' },
    canSignIn: true,
    resolveSession: session,
    signIn: session,
    onSessionChange: () => () => undefined,
  };
}

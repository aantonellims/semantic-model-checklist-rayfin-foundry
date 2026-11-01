import { useCallback, useEffect, useRef, useState } from 'react';
import type { AuthSettings, UserAccount, UserAuth } from '@/auth';
import { message } from '@/review-data';

/** Extra Microsoft permissions a call needs beyond the sign-in scopes; they are requested only when needed. */
export type TokenNeeds = { dataAgent?: boolean; approval?: boolean };

export const SIGN_IN_NOT_CONFIGURED = 'Microsoft sign-in is not configured for this deployment. Redeploy with the sign-in registration (see README).';
const SIGN_IN_AGAIN = /sign in again/i;

/**
 * The signed-in user's Microsoft session. A token is requested for every call and handed straight to it:
 * it is never kept in React state, so it cannot outlive the call or be rendered.
 *
 * `hint` is the e-mail of the Fabric account already signed in to the app. While it is known the session signs that person in
 * by itself, so the user is only asked to act when Microsoft really needs it (consent, or a browser that blocks the hidden request).
 */
export function useUserSession(auth: UserAuth | undefined, settings: AuthSettings | null | undefined, hint?: string) {
  const [restored, setRestored] = useState<UserAccount>();
  const [settled, setSettled] = useState<{ auth: UserAuth; hint?: string }>();
  const [signingIn, setSigningIn] = useState(false);
  const [problem, setProblem] = useState('');
  const [expired, setExpired] = useState(false);
  const refreshNext = useRef(false);

  useEffect(() => {
    if (!auth) return;
    let active = true;
    auth.restore(hint).then(
      (account) => { if (active) { setRestored(account); setSettled({ auth, hint }); } },
      (failure: unknown) => { if (active) { setProblem(message(failure)); setSettled({ auth, hint }); } },
    );
    return () => { active = false; };
  }, [auth, hint]);
  // True from the first render with a sign-in configured until the automatic sign-in has answered for this person.
  const restoring = !!auth && !(settled && settled.auth === auth && settled.hint === hint);

  const signIn = useCallback(async (): Promise<UserAccount | undefined> => {
    if (!auth) return undefined;
    setSigningIn(true);
    setProblem('');
    try {
      const account = await auth.signIn(hint);
      setRestored(account);
      setExpired(false);
      refreshNext.current = false;
      return account;
    } catch (failure) {
      setProblem(message(failure));
      return undefined;
    } finally {
      setSigningIn(false);
    }
  }, [auth, hint]);

  const signOut = useCallback(async () => {
    if (!auth) return;
    setProblem('');
    try {
      await auth.signOut();
    } catch (failure) {
      setProblem(message(failure));
    }
    setRestored(auth.account());
    setExpired(false);
  }, [auth]);

  const withToken = useCallback(async <T>(needs: TokenNeeds, work: (userToken: string) => Promise<T>): Promise<T> => {
    if (!auth || !settings) throw new Error(SIGN_IN_NOT_CONFIGURED);
    const scopes = [
      ...settings.scopes, ...(needs.dataAgent ? settings.dataAgentScopes : []), ...(needs.approval ? settings.approvalScopes : []),
    ];
    const forceRefresh = refreshNext.current;
    refreshNext.current = false;
    const userToken = await auth.getToken([...new Set(scopes)], forceRefresh ? { forceRefresh: true } : undefined);
    try {
      const result = await work(userToken);
      // Only a call made with a freshly requested token shows the sign-in is good again; an older call finishing late proves nothing.
      if (forceRefresh) setExpired(false);
      return result;
    } catch (failure) {
      if (SIGN_IN_AGAIN.test(message(failure))) {
        refreshNext.current = true;
        setExpired(true);
      }
      throw failure;
    }
  }, [auth, settings]);

  return { account: auth && !restoring ? restored : undefined, restoring, signingIn, problem, expired, signIn, signOut, withToken };
}

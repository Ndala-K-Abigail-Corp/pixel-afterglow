/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { createContext, useContext, useState, useEffect, useCallback, useRef } from 'react';
import type { User } from 'firebase/auth';
import { isFirebaseConfigured } from '../lib/firebase';
import { subscribeToIdTokenChanges, signOutUser } from '../lib/auth';
import { fetchUserProfile } from '../logic/userProfile';
import { savePreferredNickname } from '../logic/multiplayerRoom';
import type { UserProfile } from '../types/profile';

export type ProfileLoadStatus = 'idle' | 'loading' | 'loaded' | 'missing' | 'error';

export interface AuthContextValue {
  user: User | null;
  uid: string | null;
  profile: UserProfile | null;
  profileStatus: ProfileLoadStatus;
  profileError: string | null;
  isAnonymous: boolean;
  isSignedInAccount: boolean;
  isAdmin: boolean;
  isLoadingAuth: boolean;
  isLoadingProfile: boolean;
  needsProfileCompletion: boolean;
  refreshProfile: () => Promise<UserProfile | null>;
  refreshAdminClaim: () => Promise<boolean>;
  setProfileState: (next: UserProfile | null) => void;
  signOut: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

export const AuthProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [user, setUser] = useState<User | null>(null);
  const [profile, setProfile] = useState<UserProfile | null>(null);
  const [profileStatus, setProfileStatus] = useState<ProfileLoadStatus>('idle');
  const [profileError, setProfileError] = useState<string | null>(null);
  const [isAdmin, setIsAdmin] = useState<boolean>(false);
  const [isLoadingAuth, setIsLoadingAuth] = useState<boolean>(() => isFirebaseConfigured());

  const loadSeqRef = useRef<number>(0);
  const loadedUidRef = useRef<string | null>(null);
  const profileRef = useRef<UserProfile | null>(null);
  profileRef.current = profile;

  const loadProfileForUser = useCallback(async (firebaseUser: User | null) => {
    const seq = ++loadSeqRef.current;

    if (!firebaseUser || firebaseUser.isAnonymous) {
      loadedUidRef.current = null;
      setProfile(null);
      setProfileStatus('idle');
      setProfileError(null);
      return null;
    }

    const isSameLoadedUser =
      loadedUidRef.current === firebaseUser.uid && Boolean(profileRef.current);

    if (!isSameLoadedUser) {
      setProfile(null);
      setProfileStatus('loading');
      setProfileError(null);
    }

    try {
      const loaded = await fetchUserProfile(firebaseUser.uid);
      if (seq !== loadSeqRef.current) {
        return null;
      }
      loadedUidRef.current = firebaseUser.uid;
      if (loaded) {
        setProfile(loaded);
        setProfileStatus('loaded');
        setProfileError(null);
        if (loaded.username) {
          savePreferredNickname(loaded.username);
        }
        return loaded;
      }
      setProfile(null);
      setProfileStatus('missing');
      setProfileError(null);
      return null;
    } catch (err) {
      if (seq !== loadSeqRef.current) {
        return null;
      }
      // Preserve an already-loaded profile for the same UID on transient refresh errors;
      // otherwise enter explicit 'error' state (NEVER 'missing') so onboarding is not triggered.
      if (!isSameLoadedUser) {
        setProfile(null);
        setProfileStatus('error');
        setProfileError(
          err instanceof Error && err.message
            ? err.message
            : 'Unable to load your player profile. Please try again.'
        );
      }
      return null;
    }
  }, []);

  useEffect(() => {
    if (!isFirebaseConfigured()) {
      setIsLoadingAuth(false);
      setProfileStatus('idle');
      return;
    }

    let isMounted = true;
    const unsubscribe = subscribeToIdTokenChanges(
      (nextUser) => {
        if (!isMounted) return;
        setUser(nextUser);
        if (!nextUser || nextUser.isAnonymous) {
          loadSeqRef.current += 1;
          loadedUidRef.current = null;
          setProfile(null);
          setProfileStatus('idle');
          setProfileError(null);
          setIsAdmin(false);
          setIsLoadingAuth(false);
          return;
        }

        const isSameLoadedUser =
          loadedUidRef.current === nextUser.uid && Boolean(profileRef.current);
        if (!isSameLoadedUser) {
          setIsLoadingAuth(true);
          setProfileStatus('loading');
          setProfileError(null);
        }

        // Verify administrator role exclusively via signed Firebase Auth custom claims
        void nextUser
          .getIdTokenResult()
          .then((tokenResult) => {
            if (isMounted) {
              setIsAdmin(tokenResult.claims?.admin === true);
            }
          })
          .catch(() => {
            if (isMounted) setIsAdmin(false);
          });

        void loadProfileForUser(nextUser).finally(() => {
          if (isMounted) {
            setIsLoadingAuth(false);
          }
        });
      },
      () => {
        if (isMounted) {
          setIsAdmin(false);
          setIsLoadingAuth(false);
        }
      }
    );

    return () => {
      isMounted = false;
      unsubscribe();
    };
  }, [loadProfileForUser]);

  const refreshProfile = useCallback(async () => {
    if (!user || user.isAnonymous) return null;
    setIsLoadingAuth(true);
    try {
      return await loadProfileForUser(user);
    } finally {
      setIsLoadingAuth(false);
    }
  }, [loadProfileForUser, user]);

  /**
   * Forces a fresh ID token fetch from Firebase Auth so revoked or newly granted
   * `{ admin: true }` custom claims are reflected immediately and expired tokens fail closed.
   */
  const refreshAdminClaim = useCallback(async (): Promise<boolean> => {
    if (!user || user.isAnonymous) {
      setIsAdmin(false);
      return false;
    }
    try {
      const tokenResult = await user.getIdTokenResult(true);
      const verified = tokenResult.claims?.admin === true;
      setIsAdmin(verified);
      return verified;
    } catch {
      setIsAdmin(false);
      return false;
    }
  }, [user]);

  const setProfileState = useCallback((next: UserProfile | null) => {
    setProfile(next);
    if (next) {
      loadedUidRef.current = next.uid;
      setProfileStatus('loaded');
      setProfileError(null);
      if (next.username) {
        savePreferredNickname(next.username);
      }
    } else {
      loadedUidRef.current = null;
      setProfileStatus('idle');
      setProfileError(null);
    }
  }, []);

  const handleSignOut = useCallback(async () => {
    await signOutUser();
    loadSeqRef.current += 1;
    loadedUidRef.current = null;
    setUser(null);
    setProfile(null);
    setProfileStatus('idle');
    setProfileError(null);
    setIsAdmin(false);
    setIsLoadingAuth(false);
  }, []);

  const isAnonymous = Boolean(user?.isAnonymous);
  const isSignedInAccount = Boolean(user && !user.isAnonymous);
  const isLoadingProfile = profileStatus === 'loading';
  const needsProfileCompletion = Boolean(
    isSignedInAccount && !isLoadingAuth && profileStatus === 'missing' && !profile
  );

  return (
    <AuthContext.Provider
      value={{
        user,
        uid: user?.uid ?? null,
        profile,
        profileStatus,
        profileError,
        isAnonymous,
        isSignedInAccount,
        isAdmin,
        isLoadingAuth,
        isLoadingProfile,
        needsProfileCompletion,
        refreshProfile,
        refreshAdminClaim,
        setProfileState,
        signOut: handleSignOut,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
};

// eslint-disable-next-line react-refresh/only-export-components
export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) {
    // Graceful fallback for isolated component tests rendered outside AuthProvider
    return {
      user: null,
      uid: null,
      profile: null,
      profileStatus: 'idle',
      profileError: null,
      isAnonymous: false,
      isSignedInAccount: false,
      isAdmin: false,
      isLoadingAuth: false,
      isLoadingProfile: false,
      needsProfileCompletion: false,
      refreshProfile: async () => null,
      refreshAdminClaim: async () => false,
      setProfileState: () => {},
      signOut: async () => {},
    };
  }
  return ctx;
}

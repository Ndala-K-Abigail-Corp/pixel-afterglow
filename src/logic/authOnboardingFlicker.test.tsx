// @vitest-environment jsdom
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, act, fireEvent, waitFor } from '@testing-library/react';
import type { User } from 'firebase/auth';
import { AuthProvider, useAuth } from '../context/AuthContext';
import { AudioProvider } from '../context/AudioContext';
import { AuthProfileModal } from '../components/auth/AuthProfileModal';
import type { UserProfile } from '../types/profile';

type IdTokenCallback = (user: User | null) => void;
let capturedAuthCallback: IdTokenCallback | null = null;

vi.mock('../lib/firebase', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/firebase')>();
  return {
    ...actual,
    isFirebaseConfigured: vi.fn(() => true),
  };
});

vi.mock('../lib/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/auth')>();
  return {
    ...actual,
    subscribeToIdTokenChanges: vi.fn((cb: IdTokenCallback) => {
      capturedAuthCallback = cb;
      return () => {
        capturedAuthCallback = null;
      };
    }),
    signOutUser: vi.fn(async () => {}),
  };
});

vi.mock('../logic/userProfile', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../logic/userProfile')>();
  return {
    ...actual,
    fetchUserProfile: vi.fn(),
  };
});

import { fetchUserProfile } from '../logic/userProfile';

const EXISTING_PROFILE: UserProfile = {
  uid: 'existing-uid-1',
  username: 'RetroLegend',
  usernameLower: 'retrolegend',
  displayName: 'RetroLegend',
  email: 'retro@example.com',
  emailVerified: true,
  countryCode: 'ZM',
  countryName: 'Zambia',
  avatarId: 'dragon',
  authProvider: 'google',
  accountStatus: 'active',
  createdAt: 1700000000000,
  updatedAt: 1700000000000,
  stats: { gamesPlayed: 12, gamesWon: 8, gamesLost: 4, gameRecords: {} },
};

function makeFakeUser(uid: string, email = 'retro@example.com'): User {
  return {
    uid,
    email,
    displayName: 'Retro Legend',
    isAnonymous: false,
    emailVerified: true,
    providerData: [{ providerId: 'google.com' }],
    getIdTokenResult: vi.fn(async () => ({ claims: {} })),
  } as unknown as User;
}

const AuthStatusProbe: React.FC = () => {
  const auth = useAuth();
  return (
    <div>
      <span data-testid="probe-status">{auth.profileStatus}</span>
      <span data-testid="probe-needs-completion">{String(auth.needsProfileCompletion)}</span>
      <span data-testid="probe-username">{auth.profile?.username ?? ''}</span>
      <span data-testid="probe-country">{auth.profile?.countryCode ?? ''}</span>
      <AuthProfileModal
        isOpen={true}
        onClose={() => {}}
      />
    </div>
  );
};

describe('Auth & Profile Initialization — Prevent Onboarding Flicker for Existing Users', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    capturedAuthCallback = null;
  });

  afterEach(() => {
    cleanup();
  });

  it('never renders onboarding while an existing user profile is still loading after sign-in', async () => {
    let resolveProfile!: (val: UserProfile | null) => void;
    vi.mocked(fetchUserProfile).mockImplementation(
      () =>
        new Promise<UserProfile | null>((resolve) => {
          resolveProfile = resolve;
        })
    );

    render(
      <AudioProvider>
        <AuthProvider>
          <AuthStatusProbe />
        </AuthProvider>
      </AudioProvider>
    );

    // 1. App starts signed out -> isLoadingAuth becomes false
    act(() => {
      capturedAuthCallback?.(null);
    });
    expect(screen.getByTestId('probe-status').textContent).toBe('idle');
    expect(screen.getByTestId('probe-needs-completion').textContent).toBe('false');

    // 2. Existing registered user signs back in -> Firestore profile fetch is still in flight
    act(() => {
      capturedAuthCallback?.(makeFakeUser('existing-uid-1'));
    });

    // CRITICAL: Must show loading state, NOT onboarding / Complete Profile!
    expect(screen.getByTestId('probe-status').textContent).toBe('loading');
    expect(screen.getByTestId('probe-needs-completion').textContent).toBe('false');
    expect(screen.getByTestId('auth-profile-loading')).toBeTruthy();
    expect(screen.queryByText('Complete Profile')).toBeNull();

    // 3. Firestore resolves with existing user's saved username and country
    await act(async () => {
      resolveProfile(EXISTING_PROFILE);
    });

    await waitFor(() => {
      expect(screen.getByTestId('probe-status').textContent).toBe('loaded');
    });
    expect(screen.getByTestId('probe-needs-completion').textContent).toBe('false');
    expect(screen.getByTestId('probe-username').textContent).toBe('RetroLegend');
    expect(screen.getByTestId('probe-country').textContent).toBe('ZM');
    expect(screen.queryByTestId('auth-profile-loading')).toBeNull();
    expect(screen.queryByText('Complete Profile')).toBeNull();
  });

  it('displays onboarding ONLY after Firestore confirms a new user has no existing profile', async () => {
    vi.mocked(fetchUserProfile).mockResolvedValue(null);

    render(
      <AudioProvider>
        <AuthProvider>
          <AuthStatusProbe />
        </AuthProvider>
      </AudioProvider>
    );

    act(() => {
      capturedAuthCallback?.(null);
    });

    await act(async () => {
      capturedAuthCallback?.(makeFakeUser('brand-new-uid', 'newbie@example.com'));
    });

    await waitFor(() => {
      expect(screen.getByTestId('probe-status').textContent).toBe('missing');
    });
    expect(screen.getByTestId('probe-needs-completion').textContent).toBe('true');
    expect(screen.getByText('Complete Profile')).toBeTruthy();
  });

  it('shows a retryable error state instead of onboarding when profile retrieval fails', async () => {
    vi.mocked(fetchUserProfile)
      .mockRejectedValueOnce(new Error('Network unavailable'))
      .mockResolvedValueOnce(EXISTING_PROFILE);

    render(
      <AudioProvider>
        <AuthProvider>
          <AuthStatusProbe />
        </AuthProvider>
      </AudioProvider>
    );

    act(() => {
      capturedAuthCallback?.(null);
    });

    await act(async () => {
      capturedAuthCallback?.(makeFakeUser('existing-uid-1'));
    });

    // Must NOT treat retrieval error as a new user needing onboarding
    await waitFor(() => {
      expect(screen.getByTestId('probe-status').textContent).toBe('error');
    });
    expect(screen.getByTestId('probe-needs-completion').textContent).toBe('false');
    expect(screen.getByTestId('auth-profile-error')).toBeTruthy();
    expect(screen.queryByText('Complete Profile')).toBeNull();

    // Clicking Retry loads the existing profile cleanly
    fireEvent.click(screen.getByTestId('auth-profile-retry-btn'));

    await waitFor(() => {
      expect(screen.getByTestId('probe-status').textContent).toBe('loaded');
    });
    expect(screen.getByTestId('probe-username').textContent).toBe('RetroLegend');
    expect(screen.getByTestId('probe-country').textContent).toBe('ZM');
  });

  it('ignores stale profile responses if the user signs out before lookup completes', async () => {
    let resolveStale!: (val: UserProfile | null) => void;
    vi.mocked(fetchUserProfile).mockImplementation(
      () =>
        new Promise<UserProfile | null>((resolve) => {
          resolveStale = resolve;
        })
    );

    render(
      <AudioProvider>
        <AuthProvider>
          <AuthStatusProbe />
        </AuthProvider>
      </AudioProvider>
    );

    act(() => {
      capturedAuthCallback?.(makeFakeUser('existing-uid-1'));
    });
    expect(screen.getByTestId('probe-status').textContent).toBe('loading');

    // User signs out before profile fetch finishes
    act(() => {
      capturedAuthCallback?.(null);
    });
    expect(screen.getByTestId('probe-status').textContent).toBe('idle');

    // Late resolution from previous session must be ignored
    await act(async () => {
      resolveStale(EXISTING_PROFILE);
    });
    expect(screen.getByTestId('probe-status').textContent).toBe('idle');
    expect(screen.getByTestId('probe-username').textContent).toBe('');
  });
});

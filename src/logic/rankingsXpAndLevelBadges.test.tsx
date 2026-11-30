// @vitest-environment jsdom
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import { AudioProvider } from '../context/AudioContext';
import {
  calculateArcadeXpProgress,
  computeEffectiveArcadeXp,
  createEmptyProgression,
} from './arcadeProgression';
import {
  getLeaderboardQualificationStatus,
  rankLeaderboardEntries,
  MIN_LEADERBOARD_GAMES,
} from './leaderboards';
import { buildGameResultId } from './gameHistory';
import { ArcadeLevelBadge } from '../components/common/ArcadeLevelBadge';
import {
  clearPlayerLevelBadgeCache,
  setCachedPlayerLevelBadge,
} from '../hooks/usePlayerLevelBadges';
import { MultiplayerLobbyAndWaitingRoom } from '../components/multiplayer/MultiplayerLobbyAndWaitingRoom';
import { SnakeMultiplayerView } from '../components/game/SnakeMultiplayerView';
import { applyPlayerJoinOrReconnect, buildInitialRoomDocument } from './multiplayerRoom';
import type { LeaderboardEntryDoc } from '../types/arcadePlatform';
import type { MultiplayerRoomDocument } from '../types/multiplayer';
import type { UserProfile } from '../types/profile';
import type { UseMultiplayerRoomResult } from '../hooks/useMultiplayerRoom';

const REGISTERED_PROFILE: UserProfile = {
  uid: 'guest-2',
  username: 'SnakeChamp',
  usernameLower: 'snakechamp',
  displayName: 'SnakeChamp',
  email: 'champ@example.com',
  emailVerified: true,
  countryCode: 'ZM',
  countryName: 'Zambia',
  avatarId: 'dragon',
  authProvider: 'google',
  accountStatus: 'active',
  createdAt: 1700000000000,
  updatedAt: 1700000000000,
  stats: { gamesPlayed: 0, gamesWon: 0, gamesLost: 0, gameRecords: {} },
};

vi.mock('../lib/firebase', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/firebase')>();
  return {
    ...actual,
    isFirebaseConfigured: vi.fn(() => false),
  };
});

vi.mock('../context/AuthContext', () => ({
  useAuth: () => ({
    user: { uid: 'guest-2', isAnonymous: false },
    uid: 'guest-2',
    profile: REGISTERED_PROFILE,
    profileStatus: 'loaded',
    profileError: null,
    isAnonymous: false,
    isSignedInAccount: true,
    isAdmin: false,
    isLoadingAuth: false,
    isLoadingProfile: false,
    needsProfileCompletion: false,
    refreshProfile: vi.fn(async () => REGISTERED_PROFILE),
    refreshAdminClaim: vi.fn(async () => false),
    setProfileState: vi.fn(),
    signOut: vi.fn(async () => {}),
  }),
  AuthProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

let mockRoomHook: UseMultiplayerRoomResult;

vi.mock('../hooks/useMultiplayerRoom', () => ({
  useMultiplayerRoom: () => mockRoomHook,
}));

vi.mock('./matchRecording', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./matchRecording')>();
  return {
    ...actual,
    recordVerifiedMultiplayerMatchForPlayer: vi.fn(async () => ({
      recorded: true,
      resultId: 'mp_snake_SNK777_r1_guest-2',
    })),
  };
});

import { recordVerifiedMultiplayerMatchForPlayer } from './matchRecording';

function makeSnakeRoom(status: 'waiting' | 'in_progress' | 'completed'): MultiplayerRoomDocument {
  const nowMs = Date.now();
  let room = buildInitialRoomDocument({
    roomCode: 'SNK777',
    gameType: 'snake',
    hostUid: 'host-1',
    hostNickname: 'VeryLongHostName',
    maxPlayers: 10,
    nowMs,
  });
  room = applyPlayerJoinOrReconnect({
    room,
    uid: 'guest-2',
    nickname: 'SnakeChamp',
    expectedGameType: 'snake',
    nowMs,
  });
  return {
    ...room,
    status,
    roundNumber: 1,
    startedAt: status === 'waiting' ? null : nowMs,
    completedAt: status === 'completed' ? nowMs + 5000 : null,
    snakeMatchResult:
      status === 'completed'
        ? {
            sessionId: `snake_SNK777_r1_${nowMs}`,
            roundNumber: 1,
            winnerUids: ['guest-2'],
            isDraw: false,
            scores: { 'host-1': 20, 'guest-2': 50 },
            completedAt: nowMs + 5000,
          }
        : null,
  };
}

describe('Snake Rankings Recording, Achievement↔Dashboard XP Sync, and Multiplayer Level Badges', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearPlayerLevelBadgeCache();
  });

  afterEach(() => {
    cleanup();
  });

  it('records Snake multiplayer matches ONLY after Firestore commits room.status === completed with snakeMatchResult (no premature race)', async () => {
    const inProgressRoom = makeSnakeRoom('in_progress');
    mockRoomHook = {
      room: inProgressRoom,
      uid: 'guest-2',
      isHost: false,
      isLoading: false,
      isReconnecting: false,
      isSynchronizing: false,
      isConnected: true,
      connectionState: 'connected',
      failedReconnectRoomCode: null,
      error: null,
      preferredNickname: 'SnakeChamp',
      invitedRoomCode: null,
      invitationStatus: 'idle',
      invitationRoomInfo: null,
      dismissInvitation: vi.fn(),
      createRoom: vi.fn(async () => null),
      joinRoom: vi.fn(async () => null),
      updateRoomSettings: vi.fn(async () => null),
      retryReconnect: vi.fn(async () => {}),
      leaveRoom: vi.fn(async () => {}),
      closeRoom: vi.fn(async () => {}),
      syncRoom: vi.fn(),
      refreshRoom: vi.fn(async () => inProgressRoom),
      clearError: vi.fn(),
    };

    const { rerender } = render(
      <AudioProvider>
        <SnakeMultiplayerView onBackToHome={() => {}} />
      </AudioProvider>
    );

    // Must NOT record while room is still in_progress
    expect(recordVerifiedMultiplayerMatchForPlayer).not.toHaveBeenCalled();

    // Firestore commits completed room with authoritative snakeMatchResult
    const completedRoom = makeSnakeRoom('completed');
    mockRoomHook = { ...mockRoomHook, room: completedRoom };
    rerender(
      <AudioProvider>
        <SnakeMultiplayerView onBackToHome={() => {}} />
      </AudioProvider>
    );

    await waitFor(() => {
      expect(recordVerifiedMultiplayerMatchForPlayer).toHaveBeenCalledTimes(1);
    });
    expect(recordVerifiedMultiplayerMatchForPlayer).toHaveBeenCalledWith(
      expect.objectContaining({
        roomCode: 'SNK777',
        gameId: 'snake',
        roundNumber: 1,
        playerUid: 'guest-2',
        outcome: 'win',
        score: 50,
        opponentUids: ['host-1'],
      })
    );
  });

  it('enforces independent 3-game qualification per game, unique multi-round IDs, and global/country Snake rankings', () => {
    // Independent per-game qualification
    expect(getLeaderboardQualificationStatus('snake', 2).isQualified).toBe(false);
    expect(getLeaderboardQualificationStatus('snake', MIN_LEADERBOARD_GAMES).isQualified).toBe(true);
    expect(getLeaderboardQualificationStatus('memory-match', 3).isQualified).toBe(true);
    expect(getLeaderboardQualificationStatus('tic-tac-toe', 2).isQualified).toBe(false);

    // Multi-round unique resultIds in the same session prevent duplicates while recording each round
    const r1 = buildGameResultId({ gameId: 'snake', mode: 'multiplayer', sessionId: 'SNK777_r1', playerUid: 'guest-2' });
    const r2 = buildGameResultId({ gameId: 'snake', mode: 'multiplayer', sessionId: 'SNK777_r2', playerUid: 'guest-2' });
    expect(r1).not.toBe(r2);

    const entries: LeaderboardEntryDoc[] = [
      {
        entryId: 'snake_all-time_all-time_u1',
        uid: 'u1',
        username: 'ZambiaAce',
        avatarId: 'dragon',
        countryCode: 'ZM',
        countryName: 'Zambia',
        gameId: 'snake',
        period: 'all-time',
        periodKey: 'all-time',
        isAnonymous: false,
        gamesPlayed: 4,
        wins: 3,
        losses: 1,
        draws: 0,
        winPercentage: 75,
        lastResultId: 'r4',
        updatedAt: 1710000000000,
      },
      {
        entryId: 'snake_all-time_all-time_u2',
        uid: 'u2',
        username: 'NotQualifiedYet',
        avatarId: 'star',
        countryCode: 'ZM',
        countryName: 'Zambia',
        gameId: 'snake',
        period: 'all-time',
        periodKey: 'all-time',
        isAnonymous: false,
        gamesPlayed: 2,
        wins: 2,
        losses: 0,
        draws: 0,
        winPercentage: 100,
        lastResultId: 'r2',
        updatedAt: 1710000000000,
      },
      {
        entryId: 'snake_all-time_all-time_anon',
        uid: 'anon1',
        username: 'Guest',
        avatarId: 'star',
        countryCode: 'ZM',
        countryName: 'Zambia',
        gameId: 'snake',
        period: 'all-time',
        periodKey: 'all-time',
        isAnonymous: true as unknown as false,
        gamesPlayed: 10,
        wins: 10,
        losses: 0,
        draws: 0,
        winPercentage: 100,
        lastResultId: 'r10',
        updatedAt: 1710000000000,
      },
    ];

    const snakeGlobal = rankLeaderboardEntries(entries, {
      gameId: 'snake',
      period: 'all-time',
      scope: 'global',
    });
    expect(snakeGlobal).toHaveLength(1);
    expect(snakeGlobal[0].username).toBe('ZambiaAce');

    const snakeCountry = rankLeaderboardEntries(entries, {
      gameId: 'snake',
      period: 'all-time',
      scope: 'country',
      countryCode: 'ZM',
    });
    expect(snakeCountry).toHaveLength(1);
    expect(snakeCountry[0].uid).toBe('u1');
  });

  it('synchronizes Achievement XP (+885 XP) into Dashboard Arcade XP & Level progression idempotently without double-counting', () => {
    const emptyProg = createEmptyProgression('user-1');
    const unlocked12 = [
      { unlocked: true, definition: { id: 'a1', xpReward: 50 } },
      { unlocked: true, definition: { id: 'a2', xpReward: 75 } },
      { unlocked: true, definition: { id: 'a3', xpReward: 100 } },
      { unlocked: true, definition: { id: 'a4', xpReward: 40 } },
      { unlocked: true, definition: { id: 'a5', xpReward: 80 } },
      { unlocked: true, definition: { id: 'a6', xpReward: 90 } },
      { unlocked: true, definition: { id: 'a7', xpReward: 60 } },
      { unlocked: true, definition: { id: 'a8', xpReward: 70 } },
      { unlocked: true, definition: { id: 'a9', xpReward: 120 } },
      { unlocked: true, definition: { id: 'a10', xpReward: 65 } },
      { unlocked: true, definition: { id: 'a11', xpReward: 85 } },
      { unlocked: true, definition: { id: 'a12', xpReward: 50 } },
      { unlocked: false, definition: { id: 'locked1', xpReward: 200 } },
    ]; // unlocked sum = 885 XP

    const effectiveXp = computeEffectiveArcadeXp({
      progression: emptyProg,
      achievements: unlocked12,
    });
    expect(effectiveXp).toBe(885);

    const progress = calculateArcadeXpProgress(effectiveXp);
    expect(progress.totalXp).toBe(885);
    expect(progress.level).toBe(5); // 700..1049 -> Level 5: Retro Regular
    expect(progress.title).toBe('Retro Regular');
    expect(progress.xpIntoLevel).toBe(185);
    expect(progress.xpRequiredForNextLevel).toBe(350);

    // Idempotency: if a1 (50 XP) is already credited in processedEventIds, do NOT double-count it
    const partiallyCredited = {
      ...emptyProg,
      totalXp: 50,
      processedEventIds: ['achievement:a1'],
    };
    expect(
      computeEffectiveArcadeXp({
        progression: partiallyCredited,
        achievements: [...unlocked12, { unlocked: true, definition: { id: 'a1', xpReward: 50 } }],
      })
    ).toBe(885);
  });

  it('renders compact LVL badges beside registered players in Waiting Room and omits badges for anonymous players', () => {
    setCachedPlayerLevelBadge('host-1', { level: 8, title: 'Arcade Veteran' });
    // guest-2 deliberately has no cached public profile (simulates anonymous guest)
    setCachedPlayerLevelBadge('guest-2', null);

    const waitingRoom = makeSnakeRoom('waiting');

    render(
      <AudioProvider>
        <MultiplayerLobbyAndWaitingRoom
          gameType="snake"
          gameTitle="Neon Snake"
          room={waitingRoom}
          uid="host-1"
          isHost={true}
          isLoading={false}
          isReconnecting={false}
          error={null}
          preferredNickname="VeryLongHostName"
          onCreateRoom={vi.fn(async () => null)}
          onJoinRoom={vi.fn(async () => null)}
          onStartGame={vi.fn(async () => {})}
          onLeaveRoom={vi.fn(async () => {})}
          onCloseRoom={vi.fn(async () => {})}
          onClearError={vi.fn()}
        />
      </AudioProvider>
    );

    const hostBadge = screen.getByTestId('waiting-player-level-0');
    expect(hostBadge.textContent).toBe('LVL 8');
    expect(hostBadge.getAttribute('title')).toBe('Level 8 · Arcade Veteran');

    // Anonymous guest has no fabricated level badge
    expect(screen.queryByTestId('waiting-player-level-1')).toBeNull();

    // Standalone badge renders null for missing/invalid levels
    const { container } = render(<ArcadeLevelBadge level={null} />);
    expect(container.firstChild).toBeNull();
  });
});

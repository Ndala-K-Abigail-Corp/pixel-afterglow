// @vitest-environment jsdom
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { AudioProvider } from '../context/AudioContext';
import { AuthProvider } from '../context/AuthContext';
import { SnakeMultiplayerView } from '../components/game/SnakeMultiplayerView';
import {
  applyPlayerJoinOrReconnect,
  buildInitialRoomDocument,
  clearActiveRoomSession,
  detectActiveRoomSessionGameType,
  parseRoomInvitationFromUrl,
  saveActiveRoomSession,
} from './multiplayerRoom';
import {
  buildSnakeMultiplayerSessionId,
  createSharedMultiplayerSnakeArenaFromRoom,
  MP_SNAKE_PLAYER_COLORS,
} from '../backend/snakeRealtimeEngine';
import { parseFirestoreRoomDocument } from '../schemas/multiplayerSchemas';
import type { MultiplayerRoomDocument } from '../types/multiplayer';
import type { UseMultiplayerRoomResult } from '../hooks/useMultiplayerRoom';

let mockHookState: UseMultiplayerRoomResult;

vi.mock('../lib/firebase', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/firebase')>();
  return {
    ...actual,
    isFirebaseConfigured: vi.fn(() => false),
  };
});

vi.mock('../hooks/useMultiplayerRoom', () => ({
  useMultiplayerRoom: () => mockHookState,
}));

vi.mock('./matchRecording', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./matchRecording')>();
  return {
    ...actual,
    startSnakeMultiplayerRoom: vi.fn(),
    completeSnakeMultiplayerRoom: vi.fn(),
    recordVerifiedMultiplayerMatchForPlayer: vi.fn(async () => ({ recorded: false, reason: 'anonymous' })),
  };
});

import { startSnakeMultiplayerRoom } from './matchRecording';

function makeMockHookResult(
  overrides: Partial<UseMultiplayerRoomResult>
): UseMultiplayerRoomResult {
  return {
    room: null,
    uid: 'guest-2',
    isHost: false,
    isLoading: false,
    isReconnecting: false,
    isSynchronizing: false,
    isConnected: true,
    connectionState: 'connected',
    failedReconnectRoomCode: null,
    error: null,
    preferredNickname: 'GuestTwo',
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
    refreshRoom: vi.fn(async () => buildTwoPlayerSnakeWaitingRoom()),
    clearError: vi.fn(),
    ...overrides,
  };
}

function buildTwoPlayerSnakeWaitingRoom(nowMs = Date.now()): MultiplayerRoomDocument {
  let room = buildInitialRoomDocument({
    roomCode: 'SNAK22',
    gameType: 'snake',
    hostUid: 'host-1',
    hostNickname: 'HostSnake',
    maxPlayers: 10,
    nowMs,
  });
  room = applyPlayerJoinOrReconnect({
    room,
    uid: 'guest-2',
    nickname: 'GuestSnake',
    expectedGameType: 'snake',
    nowMs,
  });
  return room;
}

describe('Snake Multiplayer — Host & Non-Host Start Transition Regression Suite', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearActiveRoomSession('snake');
    clearActiveRoomSession('memory-match');
    clearActiveRoomSession('tic-tac-toe');
  });

  afterEach(() => {
    cleanup();
  });

  it('transitions the non-host into the active Snake arena (not kicked to lobby) when host starts the match', async () => {
    const nowMs = Date.now();
    const waitingRoom = buildTwoPlayerSnakeWaitingRoom(nowMs);
    mockHookState = makeMockHookResult({
      room: waitingRoom,
      uid: 'guest-2',
      isHost: false,
    });

    const { rerender } = render(
      <AuthProvider>
        <AudioProvider>
          <SnakeMultiplayerView onBackToHome={() => {}} />
        </AudioProvider>
      </AuthProvider>
    );

    // Non-host is initially in the waiting room
    expect(screen.getByTestId('multiplayer-waiting-room')).toBeTruthy();
    expect(screen.queryByTestId('multiplayer-lobby-entry')).toBeNull();

    // Host starts the match -> Firestore pushes room.status = 'in_progress' to non-host
    const startedAt = nowMs + 1000;
    const inProgressRoom: MultiplayerRoomDocument = {
      ...waitingRoom,
      status: 'in_progress',
      currentTurnUid: 'host-1',
      startedAt,
      completedAt: null,
      lastActivityAt: startedAt,
    };

    mockHookState = makeMockHookResult({
      room: inProgressRoom,
      uid: 'guest-2',
      isHost: false,
    });

    rerender(
      <AuthProvider>
        <AudioProvider>
          <SnakeMultiplayerView onBackToHome={() => {}} />
        </AudioProvider>
      </AuthProvider>
    );

    // Non-host MUST transition into the active Snake arena and NEVER be kicked to Create/Join lobby
    await waitFor(() => {
      expect(screen.getByTestId('snake-multiplayer-active')).toBeTruthy();
    });
    expect(screen.queryByTestId('multiplayer-lobby-entry')).toBeNull();
    expect(screen.getByTestId('snake-mp-grid')).toBeTruthy();
    expect(screen.getByText('HostSnake')).toBeTruthy();
    expect(screen.getByText('GuestSnake')).toBeTruthy();

    // Non-host can steer their own snake via keyboard without errors
    fireEvent.keyDown(window, { key: 'ArrowUp' });
    expect(screen.getByTestId('snake-multiplayer-active')).toBeTruthy();
  });

  it('produces identical deterministic sessionId, players, colors, spawns, and apples for host and non-host', () => {
    const waitingRoom = buildTwoPlayerSnakeWaitingRoom(1710000000000);
    const startedAt = 1710000055000;
    const startedRoom: MultiplayerRoomDocument = {
      ...waitingRoom,
      status: 'in_progress',
      currentTurnUid: 'host-1',
      startedAt,
      lastActivityAt: startedAt,
      roundNumber: 1,
    };

    const hostArena = createSharedMultiplayerSnakeArenaFromRoom(startedRoom);
    const guestArena = createSharedMultiplayerSnakeArenaFromRoom(startedRoom);

    expect(hostArena.sessionId).toBe(buildSnakeMultiplayerSessionId('SNAK22', 1, startedAt));
    expect(guestArena.sessionId).toBe(hostArena.sessionId);
    expect(guestArena.playerOrder).toEqual(['host-1', 'guest-2']);
    expect(guestArena.apples).toEqual(hostArena.apples);
    expect(guestArena.obstacles).toEqual(hostArena.obstacles);
    expect(guestArena.snakes['host-1'].color).toBe(MP_SNAKE_PLAYER_COLORS[0]);
    expect(guestArena.snakes['guest-2'].color).toBe(MP_SNAKE_PLAYER_COLORS[1]);
    expect(guestArena.snakes['guest-2'].segments).toEqual(hostArena.snakes['guest-2'].segments);
  });

  it('transitions a host into the active arena and syncs Firestore room state on Start Match', async () => {
    const nowMs = Date.now();
    const waitingRoom = buildTwoPlayerSnakeWaitingRoom(nowMs);
    const startedAt = nowMs + 1000;
    const startedRoom: MultiplayerRoomDocument = {
      ...waitingRoom,
      status: 'in_progress',
      currentTurnUid: 'host-1',
      startedAt,
      completedAt: null,
      lastActivityAt: startedAt,
    };

    vi.mocked(startSnakeMultiplayerRoom).mockResolvedValue(startedRoom);
    const syncRoom = vi.fn();

    mockHookState = makeMockHookResult({
      room: waitingRoom,
      uid: 'host-1',
      isHost: true,
      syncRoom,
    });

    const { rerender } = render(
      <AuthProvider>
        <AudioProvider>
          <SnakeMultiplayerView onBackToHome={() => {}} />
        </AudioProvider>
      </AuthProvider>
    );

    const startBtn = screen.getByTestId('host-start-game-btn');
    fireEvent.click(startBtn);

    await waitFor(() => {
      expect(startSnakeMultiplayerRoom).toHaveBeenCalledWith('SNAK22');
      expect(syncRoom).toHaveBeenCalledWith(startedRoom);
    });

    // Reflect synced room state (as useMultiplayerRoom.syncRoom does in runtime)
    mockHookState = makeMockHookResult({
      room: startedRoom,
      uid: 'host-1',
      isHost: true,
      syncRoom,
    });
    rerender(
      <AuthProvider>
        <AudioProvider>
          <SnakeMultiplayerView onBackToHome={() => {}} />
        </AudioProvider>
      </AuthProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId('snake-multiplayer-active')).toBeTruthy();
    });
  });

  it('returns the non-host cleanly to the waiting room when the host resets after completion, and handles completed reconnects without kicking to lobby', async () => {
    const nowMs = Date.now();
    const waitingRoom = buildTwoPlayerSnakeWaitingRoom(nowMs);
    const startedAt = nowMs + 1000;
    const inProgressRoom: MultiplayerRoomDocument = {
      ...waitingRoom,
      status: 'in_progress',
      currentTurnUid: 'host-1',
      startedAt,
      lastActivityAt: startedAt,
    };

    mockHookState = makeMockHookResult({
      room: inProgressRoom,
      uid: 'guest-2',
      isHost: false,
    });

    const { rerender } = render(
      <AuthProvider>
        <AudioProvider>
          <SnakeMultiplayerView onBackToHome={() => {}} />
        </AudioProvider>
      </AuthProvider>
    );

    // Mid-match reconnect immediately enters active arena
    await waitFor(() => {
      expect(screen.getByTestId('snake-multiplayer-active')).toBeTruthy();
    });

    // Host returns room to waiting for Round 2
    const round2Waiting: MultiplayerRoomDocument = {
      ...waitingRoom,
      status: 'waiting',
      roundNumber: 2,
      startedAt: null,
      currentTurnUid: null,
      lastActivityAt: startedAt + 5000,
    };
    mockHookState = makeMockHookResult({
      room: round2Waiting,
      uid: 'guest-2',
      isHost: false,
    });

    rerender(
      <AuthProvider>
        <AudioProvider>
          <SnakeMultiplayerView onBackToHome={() => {}} />
        </AudioProvider>
      </AuthProvider>
    );

    await waitFor(() => {
      expect(screen.getByTestId('multiplayer-waiting-room')).toBeTruthy();
    });
    expect(screen.queryByTestId('multiplayer-lobby-entry')).toBeNull();

    // Reconnecting directly to a completed Snake room shows completed status, not lobby entry
    cleanup();
    const completedRoom: MultiplayerRoomDocument = {
      ...waitingRoom,
      status: 'completed',
      completedAt: startedAt + 8000,
      snakeMatchResult: {
        sessionId: buildSnakeMultiplayerSessionId('SNAK22', 1, startedAt),
        roundNumber: 1,
        winnerUids: ['guest-2'],
        isDraw: false,
        scores: { 'host-1': 10, 'guest-2': 30 },
        completedAt: startedAt + 8000,
      },
    };
    mockHookState = makeMockHookResult({
      room: completedRoom,
      uid: 'guest-2',
      isHost: false,
    });

    render(
      <AuthProvider>
        <AudioProvider>
          <SnakeMultiplayerView onBackToHome={() => {}} />
        </AudioProvider>
      </AuthProvider>
    );

    expect(screen.getByTestId('snake-multiplayer-completed-reconnect')).toBeTruthy();
    expect(screen.getByTestId('snake-mp-waiting-for-host')).toBeTruthy();
    expect(screen.queryByTestId('multiplayer-lobby-entry')).toBeNull();
  });

  it('supports Snake invite URLs, refresh session detection, and 10-player Zod schema parsing without stripping round metadata', () => {
    const parsedInvite = parseRoomInvitationFromUrl('https://pixel-afterglow.vercel.app/?game=snake&room=SNAK22');
    expect(parsedInvite?.gameType).toBe('snake');
    expect(parsedInvite?.normalizedRoomCode).toBe('SNAK22');

    const pathInvite = parseRoomInvitationFromUrl('https://pixel-afterglow.vercel.app/games/snake/SNAK22');
    expect(pathInvite?.gameType).toBe('snake');
    expect(pathInvite?.normalizedRoomCode).toBe('SNAK22');

    saveActiveRoomSession('snake', 'SNAK22');
    expect(detectActiveRoomSessionGameType()).toBe('snake');
    clearActiveRoomSession('snake');

    // 10-player Snake room passes parseFirestoreRoomDocument and retains roundNumber & isReady
    let tenPlayerRoom = buildInitialRoomDocument({
      roomCode: 'TEN999',
      gameType: 'snake',
      hostUid: 'p1',
      hostNickname: 'Player1',
      maxPlayers: 10,
      nowMs: 1710000000000,
    });
    for (let i = 2; i <= 10; i++) {
      tenPlayerRoom = applyPlayerJoinOrReconnect({
        room: tenPlayerRoom,
        uid: `p${i}`,
        nickname: `Player${i}`,
        expectedGameType: 'snake',
        nowMs: 1710000000000 + i * 100,
      });
    }
    tenPlayerRoom.roundNumber = 3;
    tenPlayerRoom.players['p2'].isReady = true;

    const validated = parseFirestoreRoomDocument(tenPlayerRoom, 'TEN999');
    expect(validated).not.toBeNull();
    expect(validated?.playerOrder).toHaveLength(10);
    expect(validated?.roundNumber).toBe(3);
    expect(validated?.players['p2'].isReady).toBe(true);
  });
});

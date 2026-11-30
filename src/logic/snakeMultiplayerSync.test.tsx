// @vitest-environment jsdom
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act, waitFor } from '@testing-library/react';
import { AudioProvider } from '../context/AudioContext';
import { AuthProvider } from '../context/AuthContext';
import { SnakeMultiplayerView } from '../components/game/SnakeMultiplayerView';
import {
  applyPlayerJoinOrReconnect,
  buildInitialRoomDocument,
} from './multiplayerRoom';
import {
  createSharedMultiplayerSnakeArenaFromRoom,
  stepMultiplayerSnakeTick,
  queueMultiplayerSnakeDirection,
  type MultiplayerSnakeArenaState,
} from '../backend/snakeRealtimeEngine';
import {
  shouldAcceptAuthoritativeSnakeState,
  shouldPublishSnakeSnapshot,
  type PublishedSnakeArenaDoc,
  type SnakeDirectionInputDoc,
} from './snakeMultiplayerSync';
import type { MultiplayerRoomDocument } from '../types/multiplayer';
import type { UseMultiplayerRoomResult } from '../hooks/useMultiplayerRoom';

const RULES_TEXT = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');

let stateListeners: Array<(state: PublishedSnakeArenaDoc) => void> = [];
let inputListeners: Array<(inputs: SnakeDirectionInputDoc[]) => void> = [];
let submittedInputs: SnakeDirectionInputDoc[] = [];
let publishedStates: MultiplayerSnakeArenaState[] = [];

vi.mock('../lib/firebase', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/firebase')>();
  return {
    ...actual,
    isFirebaseConfigured: vi.fn(() => false),
  };
});

vi.mock('./snakeMultiplayerSync', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./snakeMultiplayerSync')>();
  return {
    ...actual,
    publishAuthoritativeSnakeState: vi.fn(
      async (_roomCode: string, state: MultiplayerSnakeArenaState) => {
        publishedStates.push(state);
        const doc: PublishedSnakeArenaDoc = { ...state, updatedAt: Date.now() };
        for (const cb of stateListeners) {
          cb(doc);
        }
      }
    ),
    subscribeToAuthoritativeSnakeState: vi.fn(
      (_roomCode: string, callbacks: { onState: (state: PublishedSnakeArenaDoc) => void }) => {
        stateListeners.push(callbacks.onState);
        return () => {
          stateListeners = stateListeners.filter((fn) => fn !== callbacks.onState);
        };
      }
    ),
    submitSnakeDirectionInput: vi.fn(
      async (_roomCode: string, input: SnakeDirectionInputDoc) => {
        submittedInputs.push(input);
        for (const cb of inputListeners) {
          cb([...submittedInputs]);
        }
      }
    ),
    subscribeToSnakeDirectionInputs: vi.fn(
      (_roomCode: string, callbacks: { onInputs: (inputs: SnakeDirectionInputDoc[]) => void }) => {
        inputListeners.push(callbacks.onInputs);
        return () => {
          inputListeners = inputListeners.filter((fn) => fn !== callbacks.onInputs);
        };
      }
    ),
  };
});

let mockHookState: UseMultiplayerRoomResult;

vi.mock('../hooks/useMultiplayerRoom', () => ({
  useMultiplayerRoom: () => mockHookState,
}));

vi.mock('./matchRecording', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./matchRecording')>();
  return {
    ...actual,
    startSnakeMultiplayerRoom: vi.fn(),
    completeSnakeMultiplayerRoom: vi.fn(),
    recordVerifiedMultiplayerMatchForPlayer: vi.fn(async () => ({
      recorded: false,
      reason: 'anonymous',
    })),
  };
});

function buildInProgressSnakeRoom(nowMs = Date.now()): MultiplayerRoomDocument {
  let room = buildInitialRoomDocument({
    roomCode: 'SYNC88',
    gameType: 'snake',
    hostUid: 'host-1',
    hostNickname: 'HostPlayer',
    maxPlayers: 10,
    nowMs,
  });
  room = applyPlayerJoinOrReconnect({
    room,
    uid: 'guest-2',
    nickname: 'GuestPlayer',
    expectedGameType: 'snake',
    nowMs,
  });
  return {
    ...room,
    status: 'in_progress',
    currentTurnUid: 'host-1',
    startedAt: nowMs + 1000,
    lastActivityAt: nowMs + 1000,
    roundNumber: 1,
  };
}

function makeMockHook(overrides: Partial<UseMultiplayerRoomResult>): UseMultiplayerRoomResult {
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
    preferredNickname: 'GuestPlayer',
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
    refreshRoom: vi.fn(async () => buildInProgressSnakeRoom()),
    clearError: vi.fn(),
    ...overrides,
  };
}

describe('Multiplayer Snake — Host-Authoritative Sync, Non-Host Inputs & Winner Agreement', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stateListeners = [];
    inputListeners = [];
    submittedInputs = [];
    publishedStates = [];
  });

  afterEach(() => {
    cleanup();
  });

  it('rejects stale ticks, wrong-session snapshots, and post-completion regressions', () => {
    const room = buildInProgressSnakeRoom(1710000000000);
    const tick0 = createSharedMultiplayerSnakeArenaFromRoom(room);
    const tick1 = stepMultiplayerSnakeTick(tick0);
    const tick2 = stepMultiplayerSnakeTick(tick1);
    const completed: MultiplayerSnakeArenaState = {
      ...tick2,
      status: 'completed',
      winnerUids: ['host-1'],
      completedAtMs: Date.now(),
    };

    // Accepts newer tick for matching session
    expect(shouldAcceptAuthoritativeSnakeState(tick0, tick1, tick0.sessionId)).toBe(true);
    // Rejects stale tick
    expect(shouldAcceptAuthoritativeSnakeState(tick2, tick1, tick0.sessionId)).toBe(false);
    // Rejects wrong sessionId
    expect(
      shouldAcceptAuthoritativeSnakeState(tick0, { ...tick1, sessionId: 'other_session' }, tick0.sessionId)
    ).toBe(false);
    // Rejects resuming an in_progress snapshot after match already completed
    expect(
      shouldAcceptAuthoritativeSnakeState(completed, { ...tick2, tick: 3, status: 'in_progress' }, tick0.sessionId)
    ).toBe(false);
  });

  it('publishes snapshots on turns, apples, eliminations, completion, and periodic cadence without excessive writes', () => {
    const room = buildInProgressSnakeRoom(1710000000000);
    const tick0 = createSharedMultiplayerSnakeArenaFromRoom(room);
    const tick1 = stepMultiplayerSnakeTick(tick0);
    const tick2 = stepMultiplayerSnakeTick(tick1);

    // Initial state always publishes
    expect(shouldPublishSnakeSnapshot(null, tick0)).toBe(true);
    // Straight cruising on odd tick 1 skips write
    expect(shouldPublishSnakeSnapshot(tick0, tick1)).toBe(false);
    // Even tick 2 publishes on cadence
    expect(shouldPublishSnakeSnapshot(tick1, tick2)).toBe(true);
    // Turn on odd tick publishes immediately
    const turned = stepMultiplayerSnakeTick(queueMultiplayerSnakeDirection(tick2, 'host-1', 'down'));
    expect(shouldPublishSnakeSnapshot(tick2, turned)).toBe(true);
    // Match completion always publishes immediately
    expect(
      shouldPublishSnakeSnapshot(tick1, { ...tick1, status: 'completed', winnerUids: ['host-1'] })
    ).toBe(true);
  });

  it('non-host submits only its own steering inputs and renders authoritative host state including synchronized winner', async () => {
    const room = buildInProgressSnakeRoom();
    const initialArena = createSharedMultiplayerSnakeArenaFromRoom(room);

    mockHookState = makeMockHook({
      room,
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

    await waitFor(() => {
      expect(screen.getByTestId('snake-multiplayer-active')).toBeTruthy();
    });

    // Non-host presses ArrowUp -> submits its own UID + sessionId input doc (seq 1)
    fireEvent.keyDown(window, { key: 'ArrowUp' });
    expect(submittedInputs).toHaveLength(1);
    expect(submittedInputs[0]).toMatchObject({
      uid: 'guest-2',
      sessionId: initialArena.sessionId,
      direction: 'up',
      seq: 1,
    });

    // Host broadcasts authoritative completion snapshot -> non-host immediately shows the SAME winner
    const completedSnapshot: PublishedSnakeArenaDoc = {
      ...initialArena,
      tick: 15,
      status: 'completed',
      winnerUids: ['host-1'],
      isDraw: false,
      snakes: {
        ...initialArena.snakes,
        'host-1': { ...initialArena.snakes['host-1'], score: 40, placement: 1, alive: true },
        'guest-2': {
          ...initialArena.snakes['guest-2'],
          score: 10,
          placement: 2,
          alive: false,
          eliminationReason: 'Hit an arena obstacle',
        },
      },
      completedAtMs: Date.now(),
      updatedAt: Date.now(),
    };

    act(() => {
      for (const cb of stateListeners) {
        cb(completedSnapshot);
      }
    });

    await waitFor(() => {
      expect(screen.getByTestId('snake-mp-results-overlay')).toBeTruthy();
    });
    expect(screen.getByText(/HOSTPLAYER WINS!/i)).toBeTruthy();
    expect(screen.getByTestId('snake-mp-waiting-for-host')).toBeTruthy();
  });

  it('enforces strict host-only snakeState writes and self-only snakeInputs writes in firestore.rules', () => {
    expect(RULES_TEXT).toContain('match /snakeState/{docId}');
    expect(RULES_TEXT).toContain('allow create, update: if isActiveParentRoomHost()');
    expect(RULES_TEXT).toContain('match /snakeInputs/{playerUid}');
    expect(RULES_TEXT).toContain('&& request.auth.uid == playerUid');
    expect(RULES_TEXT).toContain("&& request.resource.data.direction in ['up', 'down', 'left', 'right']");
  });
});

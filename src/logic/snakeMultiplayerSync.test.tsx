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
  applyReturnRoomToWaiting,
  buildInitialRoomDocument,
  getRoomRoundNumber,
  shouldAcceptIncomingRoomState,
} from './multiplayerRoom';
import {
  createSharedMultiplayerSnakeArenaFromRoom,
  stepMultiplayerSnakeTick,
  queueMultiplayerSnakeDirection,
  type MultiplayerSnakeArenaState,
} from '../backend/snakeRealtimeEngine';
import {
  advanceVisualSnakeFrame,
  getActiveSnakeSyncTransport,
  interpolateGridCoord,
  MAX_VISUAL_PREDICTION_TICKS,
  normalizeRtdbSnakeArenaState,
  shouldAcceptAuthoritativeSnakeState,
  shouldClearPendingLocalInput,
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

  it('publishes every authoritative tick for smooth coalesced sync and advances bounded visual frames without altering outcomes', () => {
    const room = buildInProgressSnakeRoom(1710000000000);
    const tick0 = createSharedMultiplayerSnakeArenaFromRoom(room);
    const tick1 = stepMultiplayerSnakeTick(tick0);
    const tick2 = stepMultiplayerSnakeTick(tick1);

    // Every tick is eligible for coalesced publishing (in-flight coalescer prevents backlog)
    expect(shouldPublishSnakeSnapshot(null, tick0)).toBe(true);
    expect(shouldPublishSnakeSnapshot(tick0, tick1)).toBe(true);
    expect(shouldPublishSnakeSnapshot(tick1, tick2)).toBe(true);
    const turned = stepMultiplayerSnakeTick(queueMultiplayerSnakeDirection(tick2, 'host-1', 'down'));
    expect(shouldPublishSnakeSnapshot(tick2, turned)).toBe(true);
    expect(
      shouldPublishSnakeSnapshot(tick1, { ...tick1, status: 'completed', winnerUids: ['host-1'] })
    ).toBe(true);

    // Bounded visual dead-reckoning advances alive snake heads smoothly up to MAX_VISUAL_PREDICTION_TICKS
    const visual1 = advanceVisualSnakeFrame(tick0, 1, { uid: 'guest-2', direction: 'up' });
    expect(visual1.tick).toBe(tick0.tick);
    expect(visual1.status).toBe('in_progress');
    expect(visual1.apples).toEqual(tick0.apples);
    expect(visual1.winnerUids).toEqual([]);
    expect(visual1.snakes['guest-2'].direction).toBe('up');
    expect(visual1.snakes['guest-2'].segments[0]).not.toEqual(tick0.snakes['guest-2'].segments[0]);

    // Clamps strictly at MAX_VISUAL_PREDICTION_TICKS even if called with a larger step count
    const visualClamped = advanceVisualSnakeFrame(tick0, MAX_VISUAL_PREDICTION_TICKS + 5);
    const visualAtMax = advanceVisualSnakeFrame(tick0, MAX_VISUAL_PREDICTION_TICKS);
    expect(visualClamped.snakes['host-1'].segments).toEqual(visualAtMax.snakes['host-1'].segments);
  });

  it('returns a completed Snake session to the waiting room with the same code, lets a new player join between rounds, and rejects joins once ended', () => {
    const base = buildInProgressSnakeRoom(1710000000000);
    const completedRoom: MultiplayerRoomDocument = {
      ...base,
      status: 'completed',
      completedAt: 1710000050000,
      snakeMatchResult: {
        sessionId: 'snake_SYNC88_r1_1710000001000',
        roundNumber: 1,
        winnerUids: ['host-1'],
        isDraw: false,
        scores: { 'host-1': 30, 'guest-2': 10 },
        completedAt: 1710000050000,
      },
    };

    // Return to waiting room preserves session code & participants, clears snakeMatchResult, increments round
    const waitingRound2 = applyReturnRoomToWaiting(completedRoom, 'host-1', undefined, 1710000055000);
    expect(waitingRound2.status).toBe('waiting');
    expect(waitingRound2.roomCode).toBe('SYNC88');
    expect(waitingRound2.roundNumber).toBe(2);
    expect(waitingRound2.snakeMatchResult).toBeNull();
    expect(waitingRound2.lastCompletedRound?.winnerNames).toEqual(['HostPlayer']);
    expect(waitingRound2.playerOrder).toEqual(['host-1', 'guest-2']);

    // New player joins between rounds using the EXACT same session code
    const withPlayer3 = applyPlayerJoinOrReconnect({
      room: waitingRound2,
      uid: 'guest-3',
      nickname: 'ThirdSnake',
      expectedGameType: 'snake',
      nowMs: 1710000060000,
    });
    expect(withPlayer3.roomCode).toBe('SYNC88');
    expect(withPlayer3.playerOrder).toEqual(['host-1', 'guest-2', 'guest-3']);

    // Ended (closed) session rejects any further joins
    const closedSession: MultiplayerRoomDocument = { ...withPlayer3, status: 'closed' };
    expect(() =>
      applyPlayerJoinOrReconnect({
        room: closedSession,
        uid: 'guest-4',
        nickname: 'LatePlayer',
        expectedGameType: 'snake',
        nowMs: 1710000070000,
      })
    ).toThrow(/closed/i);

    // CRITICAL REGRESSION: shouldAcceptIncomingRoomState MUST accept completed(r1) -> waiting(r2)
    // so Return to Waiting Room never gets rejected and leaves players stuck on results!
    expect(getRoomRoundNumber(completedRoom)).toBe(1);
    expect(getRoomRoundNumber(waitingRound2)).toBe(2);
    expect(shouldAcceptIncomingRoomState(completedRoom, waitingRound2)).toBe(true);
    // And stale Round 1 completed snapshot arriving after waiting(r2) MUST be rejected
    expect(shouldAcceptIncomingRoomState(waitingRound2, completedRoom)).toBe(false);
  });

  it('interpolates single-cell, multi-cell, and shortest-modular-distance wraparound smoothly at 60 FPS', () => {
    // Ordinary 1-cell movement
    expect(interpolateGridCoord(4, 5, 0.5, 26)).toBeCloseTo(4.5, 5);
    expect(interpolateGridCoord(10, 9, 0.25, 26)).toBeCloseTo(9.75, 5);
    // Ordinary multi-cell movement across skipped ticks (must glide, NOT hard-snap!)
    expect(interpolateGridCoord(4, 6, 0.5, 26)).toBeCloseTo(5.0, 5);
    expect(interpolateGridCoord(10, 7, 0.5, 26)).toBeCloseTo(8.5, 5);
    // Forward edge wraparound (25 -> 0): shortest modular delta is +1 (never streaks across 24..1)
    expect(interpolateGridCoord(25, 0, 0.2, 26)).toBeCloseTo(25.2, 5);
    expect(interpolateGridCoord(25, 0, 0.8, 26)).toBeCloseTo(25.8, 5);
    expect(interpolateGridCoord(25, 0, 1.0, 26)).toBeCloseTo(0, 5);
    // Backward edge wraparound (0 -> 25): shortest modular delta is -1
    expect(interpolateGridCoord(0, 25, 0.5, 26)).toBeCloseTo(25.5, 5);
    // Multi-cell forward wraparound (25 -> 1): shortest modular delta is +2
    expect(interpolateGridCoord(25, 1, 0.5, 26)).toBeCloseTo(0, 5);
    // Transport resolves cleanly in offline test environment
    expect(getActiveSnakeSyncTransport()).toBe('offline');
  });

  it('supports a validated 2-turn FIFO input queue for rapid corners while rejecting illegal reversals, duplicates, and overflow', () => {
    const room = buildInProgressSnakeRoom(1710000000000);
    // guest-2 spawns at (21,21) heading 'left'
    let state = createSharedMultiplayerSnakeArenaFromRoom(room);
    expect(state.snakes['guest-2'].direction).toBe('left');

    // Valid rapid corner: Up -> Right queued before a single tick fires
    state = queueMultiplayerSnakeDirection(state, 'guest-2', 'up');
    state = queueMultiplayerSnakeDirection(state, 'guest-2', 'right');
    expect(state.snakes['guest-2'].directionQueue).toEqual(['up', 'right']);

    // Queue capacity capped at 2: 3rd turn ('down') is deterministically ignored until a tick consumes one
    const overflowed = queueMultiplayerSnakeDirection(state, 'guest-2', 'down');
    expect(overflowed.snakes['guest-2'].directionQueue).toEqual(['up', 'right']);

    // Tick 1 consumes 'up', Tick 2 consumes 'right' on consecutive ticks
    const tick1 = stepMultiplayerSnakeTick(state);
    expect(tick1.snakes['guest-2'].direction).toBe('up');
    expect(tick1.snakes['guest-2'].directionQueue).toEqual(['right']);

    const tick2 = stepMultiplayerSnakeTick(tick1);
    expect(tick2.snakes['guest-2'].direction).toBe('right');
    expect(tick2.snakes['guest-2'].directionQueue).toEqual([]);

    // Illegal 180-degree reversal sequence: Up -> Down rejected against 1st queued turn
    let illegal = createSharedMultiplayerSnakeArenaFromRoom(room);
    illegal = queueMultiplayerSnakeDirection(illegal, 'guest-2', 'up');
    illegal = queueMultiplayerSnakeDirection(illegal, 'guest-2', 'down');
    expect(illegal.snakes['guest-2'].directionQueue).toEqual(['up']);

    // Duplicate consecutive input rejected
    illegal = queueMultiplayerSnakeDirection(illegal, 'guest-2', 'up');
    expect(illegal.snakes['guest-2'].directionQueue).toEqual(['up']);

    // Direct 180-degree reversal from current direction ('left' -> 'right') rejected
    let directReverse = createSharedMultiplayerSnakeArenaFromRoom(room);
    directReverse = queueMultiplayerSnakeDirection(directReverse, 'guest-2', 'right');
    expect(directReverse.snakes['guest-2'].directionQueue).toEqual([]);
  });

  it('reconciles pending local input strictly via host lastAppliedInputSeq acknowledgement and session/alive guards', () => {
    const room = buildInProgressSnakeRoom(1710000000000);
    const arena = createSharedMultiplayerSnakeArenaFromRoom(room);
    const pending = {
      uid: 'guest-2',
      sessionId: arena.sessionId,
      direction: 'up' as const,
      seq: 4,
    };

    // Older in-flight snapshot (ackSeq = 3 < 4) MUST NOT clear pending local input
    const unackedDoc: PublishedSnakeArenaDoc = {
      ...arena,
      tick: 5,
      lastAppliedInputSeq: { 'guest-2': 3 },
      updatedAt: Date.now(),
    };
    expect(shouldClearPendingLocalInput(pending, unackedDoc)).toBe(false);

    // Snapshot acknowledging seq 4 CLEARS pending local input
    const ackedDoc: PublishedSnakeArenaDoc = {
      ...unackedDoc,
      tick: 6,
      lastAppliedInputSeq: { 'guest-2': 4 },
    };
    expect(shouldClearPendingLocalInput(pending, ackedDoc)).toBe(true);

    // Session change, completion, or player elimination CLEARS pending local input
    expect(
      shouldClearPendingLocalInput(pending, { ...unackedDoc, sessionId: 'new_session_r2' })
    ).toBe(true);
    expect(
      shouldClearPendingLocalInput(pending, { ...unackedDoc, status: 'completed' })
    ).toBe(true);
    expect(
      shouldClearPendingLocalInput(pending, {
        ...unackedDoc,
        snakes: {
          ...unackedDoc.snakes,
          'guest-2': { ...unackedDoc.snakes['guest-2'], alive: false },
        },
      })
    ).toBe(true);

    // RTDB normalizer preserves lastAppliedInputSeq
    const normalized = normalizeRtdbSnakeArenaState(ackedDoc);
    expect(normalized?.lastAppliedInputSeq).toEqual({ 'guest-2': 4 });
  });

  it('enforces game-specific player limits independently (TTT 2P, Memory Match 2-8P, Snake 2-10P) without universal override', () => {
    // 1. Tic-Tac-Toe enforces strict 2-player limit (blocks 3rd player even in waiting room)
    let tttRoom = buildInitialRoomDocument({
      roomCode: 'TTT222',
      gameType: 'tic-tac-toe',
      hostUid: 'p1',
      hostNickname: 'Player1',
    });
    tttRoom = applyPlayerJoinOrReconnect({ room: tttRoom, uid: 'p2', nickname: 'Player2', expectedGameType: 'tic-tac-toe' });
    expect(tttRoom.maxPlayers).toBe(2);
    expect(() =>
      applyPlayerJoinOrReconnect({ room: tttRoom, uid: 'p3', nickname: 'Player3', expectedGameType: 'tic-tac-toe' })
    ).toThrow(/full/i);

    // 2. Memory Match supports up to 8 players and preserves custom cardCount across rounds
    let mmRoom = buildInitialRoomDocument({
      roomCode: 'MEM888',
      gameType: 'memory-match',
      hostUid: 'p1',
      hostNickname: 'Player1',
      memorySettings: { cardCount: 40, minPlayers: 2, maxPlayers: 8 },
    });
    for (let i = 2; i <= 8; i++) {
      mmRoom = applyPlayerJoinOrReconnect({ room: mmRoom, uid: `p${i}`, nickname: `Player${i}`, expectedGameType: 'memory-match' });
    }
    expect(mmRoom.playerOrder).toHaveLength(8);
    expect(mmRoom.memoryRoomSettings?.cardCount).toBe(40);
    expect(() =>
      applyPlayerJoinOrReconnect({ room: mmRoom, uid: 'p9', nickname: 'Player9', expectedGameType: 'memory-match' })
    ).toThrow(/full/i);

    // 3. Snake supports up to 10 players and blocks 11th player
    let snkRoom = buildInitialRoomDocument({
      roomCode: 'SNK100',
      gameType: 'snake',
      hostUid: 'p1',
      hostNickname: 'Player1',
      maxPlayers: 10,
    });
    for (let i = 2; i <= 10; i++) {
      snkRoom = applyPlayerJoinOrReconnect({ room: snkRoom, uid: `p${i}`, nickname: `Player${i}`, expectedGameType: 'snake' });
    }
    expect(snkRoom.playerOrder).toHaveLength(10);
    expect(() =>
      applyPlayerJoinOrReconnect({ room: snkRoom, uid: 'p11', nickname: 'Player11', expectedGameType: 'snake' })
    ).toThrow(/full/i);
  });

  it('validates database.rules.json enforces host-only state writes and self-only input writes for RTDB', () => {
    const rtdbRules = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'database.rules.json'), 'utf8')
    );
    expect(rtdbRules.rules['.read']).toBe(false);
    expect(rtdbRules.rules['.write']).toBe(false);
    const stateRule = rtdbRules.rules.snakeSessions.$roomCode.state['.write'];
    const inputRule = rtdbRules.rules.snakeSessions.$roomCode.inputs.$playerUid['.write'];
    expect(stateRule).toContain("newData.child('hostUid').val() === auth.uid");
    expect(inputRule).toContain('auth.uid === $playerUid');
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

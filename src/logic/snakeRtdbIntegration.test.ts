/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import {
  buildFirebaseOptions,
  isRealtimeDatabaseConfigured,
  type FirebaseEnvConfig,
} from '../lib/firebase';
import {
  buildSnakeSessionMetaDoc,
  getActiveSnakeSyncTransport,
  initializeSnakeRealtimeSession,
  normalizeRtdbSnakeArenaState,
  publishAuthoritativeSnakeState,
  submitSnakeDirectionInput,
  subscribeToAuthoritativeSnakeState,
  subscribeToSnakeDirectionInputs,
} from './snakeMultiplayerSync';
import { createSharedMultiplayerSnakeArenaFromRoom } from '../backend/snakeRealtimeEngine';
import { applyPlayerJoinOrReconnect, buildInitialRoomDocument } from './multiplayerRoom';
import type { MultiplayerRoomDocument } from '../types/multiplayer';

const mockRtdbSet = vi.fn(async (..._args: unknown[]) => {});
const mockRtdbRemove = vi.fn(async (..._args: unknown[]) => {});
const mockRtdbRef = vi.fn((_db: unknown, p: string) => ({ path: p }));
const mockRtdbOnValue = vi.fn();

const mockFsDoc = vi.fn((...segments: unknown[]) => ({ segments }));
const mockFsCollection = vi.fn((...segments: unknown[]) => ({ segments }));
const mockFsSetDoc = vi.fn(async (..._args: unknown[]) => {});
const mockFsOnSnapshot = vi.fn();

let mockFirebaseConfigured = true;
let mockRtdbConfigured = true;
const fakeRtdbInstance = { __kind: 'rtdb' };
const fakeFirestoreInstance = { __kind: 'firestore' };

vi.mock('firebase/database', () => ({
  ref: (...args: unknown[]) => mockRtdbRef(args[0], args[1] as string),
  set: (...args: unknown[]) => mockRtdbSet(...args),
  remove: (...args: unknown[]) => mockRtdbRemove(...args),
  onValue: (...args: unknown[]) => mockRtdbOnValue(...args),
}));

vi.mock('firebase/firestore', () => ({
  doc: (...args: unknown[]) => mockFsDoc(...args),
  collection: (...args: unknown[]) => mockFsCollection(...args),
  setDoc: (...args: unknown[]) => mockFsSetDoc(...args),
  onSnapshot: (...args: unknown[]) => mockFsOnSnapshot(...args),
}));

vi.mock('../lib/firebase', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/firebase')>();
  return {
    ...actual,
    isFirebaseConfigured: vi.fn((customEnv?: FirebaseEnvConfig) =>
      customEnv ? actual.isFirebaseConfigured(customEnv) : mockFirebaseConfigured
    ),
    isRealtimeDatabaseConfigured: vi.fn((customEnv?: FirebaseEnvConfig) =>
      customEnv ? actual.isRealtimeDatabaseConfigured(customEnv) : mockRtdbConfigured
    ),
    getRealtimeDb: vi.fn(() => (mockFirebaseConfigured && mockRtdbConfigured ? fakeRtdbInstance : null)),
    getFirestoreDb: vi.fn(() => fakeFirestoreInstance),
  };
});

function buildSampleRoom(): MultiplayerRoomDocument {
  let room = buildInitialRoomDocument({
    roomCode: 'RTDB42',
    gameType: 'snake',
    hostUid: 'host-uid',
    hostNickname: 'HostSnake',
    maxPlayers: 10,
    nowMs: 1710000000000,
  });
  room = applyPlayerJoinOrReconnect({
    room,
    uid: 'guest-uid',
    nickname: 'GuestSnake',
    expectedGameType: 'snake',
    nowMs: 1710000001000,
  });
  return {
    ...room,
    status: 'in_progress',
    startedAt: 1710000002000,
    lastActivityAt: 1710000002000,
    roundNumber: 1,
  };
}

describe('Firebase Realtime Database Integration for Multiplayer Snake', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFirebaseConfigured = true;
    mockRtdbConfigured = true;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('detects VITE_FIREBASE_DATABASE_URL cleanly and switches active transport between rtdb, firestore, and offline', () => {
    const baseEnv: FirebaseEnvConfig = {
      VITE_FIREBASE_API_KEY: 'key',
      VITE_FIREBASE_AUTH_DOMAIN: 'proj.firebaseapp.com',
      VITE_FIREBASE_PROJECT_ID: 'proj',
      VITE_FIREBASE_STORAGE_BUCKET: 'proj.firebasestorage.app',
      VITE_FIREBASE_MESSAGING_SENDER_ID: '123',
      VITE_FIREBASE_APP_ID: '1:123:web:abc',
    };

    expect(isRealtimeDatabaseConfigured(baseEnv)).toBe(false);
    expect(buildFirebaseOptions(baseEnv).databaseURL).toBeUndefined();

    const withRtdb: FirebaseEnvConfig = {
      ...baseEnv,
      VITE_FIREBASE_DATABASE_URL: 'https://pixel-afterglow-default-rtdb.firebaseio.com',
    };
    expect(isRealtimeDatabaseConfigured(withRtdb)).toBe(true);
    expect(buildFirebaseOptions(withRtdb).databaseURL).toBe(
      'https://pixel-afterglow-default-rtdb.firebaseio.com'
    );

    mockFirebaseConfigured = true;
    mockRtdbConfigured = true;
    expect(getActiveSnakeSyncTransport()).toBe('rtdb');

    mockRtdbConfigured = false;
    expect(getActiveSnakeSyncTransport()).toBe('firestore');

    mockFirebaseConfigured = false;
    expect(getActiveSnakeSyncTransport()).toBe('offline');
  });

  it('builds RTDB session metadata with host, normalized roomCode, roundNumber, and participant allowlist', () => {
    const meta = buildSnakeSessionMetaDoc({
      roomCode: 'rtdb42',
      sessionId: 'snake_RTDB42_r1_1710000002000',
      roundNumber: 1,
      hostUid: 'host-uid',
      playerOrder: ['host-uid', 'guest-uid'],
      status: 'in_progress',
      nowMs: 1710000002500,
    });

    expect(meta).toEqual({
      roomCode: 'RTDB42',
      sessionId: 'snake_RTDB42_r1_1710000002000',
      roundNumber: 1,
      hostUid: 'host-uid',
      participants: {
        'host-uid': true,
        'guest-uid': true,
      },
      status: 'in_progress',
      createdAt: 1710000002500,
      updatedAt: 1710000002500,
    });
  });

  it('normalizes RTDB snapshots where empty arrays and null fields were stripped by Firebase RTDB', () => {
    const room = buildSampleRoom();
    const arena = createSharedMultiplayerSnakeArenaFromRoom(room);

    // Simulate Firebase RTDB JSON stripping empty arrays (`winnerUids: []`, `apples: []`)
    // and null values (`completedAtMs: null`, `eliminatedAtTick: null`, `placement: null`).
    const rtdbStripped = {
      sessionId: arena.sessionId,
      roundNumber: arena.roundNumber,
      gridSize: arena.gridSize,
      tick: 5,
      status: 'in_progress',
      isDraw: false,
      playerOrder: arena.playerOrder,
      startedAtMs: arena.startedAtMs,
      hostUid: 'host-uid',
      updatedAt: 1710000010000,
      snakes: {
        'host-uid': {
          uid: 'host-uid',
          username: 'HostSnake',
          color: '#56E0CB',
          segments: arena.snakes['host-uid'].segments,
          direction: 'right',
          queuedDirection: 'right',
          pendingGrowth: 0,
          score: 10,
          applesCollected: 1,
          snakesEaten: 0,
          alive: true,
        },
      },
    };

    const normalized = normalizeRtdbSnakeArenaState(rtdbStripped);
    expect(normalized).not.toBeNull();
    expect(normalized?.winnerUids).toEqual([]);
    expect(normalized?.apples).toEqual([]);
    expect(normalized?.obstacles).toEqual([]);
    expect(normalized?.completedAtMs).toBeNull();
    expect(normalized?.snakes['host-uid'].eliminatedAtTick).toBeNull();
    expect(normalized?.snakes['host-uid'].eliminationReason).toBeNull();
    expect(normalized?.snakes['host-uid'].placement).toBeNull();

    // Rejects malformed / non-arena payloads
    expect(normalizeRtdbSnakeArenaState(null)).toBeNull();
    expect(normalizeRtdbSnakeArenaState({ tick: 1 })).toBeNull();
  });

  it('initializes RTDB meta, publishes authoritative state, and submits/subscribes inputs via RTDB paths', async () => {
    const room = buildSampleRoom();
    const arena = createSharedMultiplayerSnakeArenaFromRoom(room);

    await initializeSnakeRealtimeSession({
      roomCode: 'rtdb42',
      sessionId: arena.sessionId,
      roundNumber: 1,
      hostUid: 'host-uid',
      playerOrder: ['host-uid', 'guest-uid'],
      status: 'in_progress',
      clearInputs: true,
    });

    expect(mockRtdbRef).toHaveBeenCalledWith(fakeRtdbInstance, 'snakeSessions/RTDB42/meta');
    expect(mockRtdbSet).toHaveBeenCalledTimes(1);
    expect(mockRtdbRef).toHaveBeenCalledWith(fakeRtdbInstance, 'snakeSessions/RTDB42/inputs');
    expect(mockRtdbRemove).toHaveBeenCalledTimes(1);

    await publishAuthoritativeSnakeState('RTDB42', arena, 'host-uid');
    expect(mockRtdbRef).toHaveBeenCalledWith(fakeRtdbInstance, 'snakeSessions/RTDB42/state');
    expect(mockRtdbSet).toHaveBeenCalledTimes(2);
    expect(mockFsSetDoc).not.toHaveBeenCalled();

    await submitSnakeDirectionInput('RTDB42', {
      uid: 'guest-uid',
      sessionId: arena.sessionId,
      direction: 'up',
      seq: 1,
      updatedAt: 1710000003000,
    });
    expect(mockRtdbRef).toHaveBeenCalledWith(
      fakeRtdbInstance,
      'snakeSessions/RTDB42/inputs/guest-uid'
    );
    expect(mockRtdbSet).toHaveBeenCalledTimes(3);

    // Subscribe to inputs filters out malformed entries
    let capturedInputs: unknown[] = [];
    mockRtdbOnValue.mockImplementationOnce((_ref, onVal) => {
      onVal({
        exists: () => true,
        val: () => ({
          'guest-uid': {
            uid: 'guest-uid',
            sessionId: arena.sessionId,
            direction: 'up',
            seq: 1,
            updatedAt: 1710000003000,
          },
          corrupt: { uid: 123 },
        }),
      });
      return () => {};
    });

    const unsub = subscribeToSnakeDirectionInputs('RTDB42', {
      onInputs: (inputs) => {
        capturedInputs = inputs;
      },
    });
    expect(capturedInputs).toHaveLength(1);
    unsub();
  });

  it('retries transiently on RTDB startup PERMISSION_DENIED race and delivers normalized snapshots once meta settles', () => {
    vi.useFakeTimers();
    const room = buildSampleRoom();
    const arena = createSharedMultiplayerSnakeArenaFromRoom(room);
    const received: unknown[] = [];
    const errors: Error[] = [];

    let attempt = 0;
    mockRtdbOnValue.mockImplementation((_ref, onVal, onErr) => {
      attempt += 1;
      if (attempt === 1) {
        onErr(new Error('permission_denied at /snakeSessions/RTDB42/state'));
      } else {
        onVal({
          exists: () => true,
          val: () => ({
            ...arena,
            winnerUids: undefined,
            completedAtMs: undefined,
            updatedAt: Date.now(),
          }),
        });
      }
      return () => {};
    });

    const unsub = subscribeToAuthoritativeSnakeState('RTDB42', {
      onState: (state) => received.push(state),
      onError: (err) => errors.push(err),
    });

    expect(attempt).toBe(1);
    expect(errors).toHaveLength(0);
    expect(received).toHaveLength(0);

    vi.advanceTimersByTime(300);

    expect(attempt).toBe(2);
    expect(errors).toHaveLength(0);
    expect(received).toHaveLength(1);
    expect((received[0] as { winnerUids: string[] }).winnerUids).toEqual([]);
    unsub();
  });

  it('falls back cleanly to Firestore subcollections when VITE_FIREBASE_DATABASE_URL is not configured', async () => {
    mockFirebaseConfigured = true;
    mockRtdbConfigured = false;
    const room = buildSampleRoom();
    const arena = createSharedMultiplayerSnakeArenaFromRoom(room);

    // initializeSnakeRealtimeSession is a safe no-op in Firestore fallback
    await initializeSnakeRealtimeSession({
      roomCode: 'RTDB42',
      sessionId: arena.sessionId,
      roundNumber: 1,
      hostUid: 'host-uid',
      playerOrder: ['host-uid', 'guest-uid'],
      status: 'in_progress',
      clearInputs: true,
    });
    expect(mockRtdbSet).not.toHaveBeenCalled();

    await publishAuthoritativeSnakeState('RTDB42', arena, 'host-uid');
    expect(mockFsSetDoc).toHaveBeenCalledTimes(1);

    await submitSnakeDirectionInput('RTDB42', {
      uid: 'guest-uid',
      sessionId: arena.sessionId,
      direction: 'left',
      seq: 2,
      updatedAt: 1710000004000,
    });
    expect(mockFsSetDoc).toHaveBeenCalledTimes(2);
  });

  it('enforces hardened participant-only reads, host-only meta/state writes, and RTDB-safe validation in database.rules.json', () => {
    const rtdbRules = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'database.rules.json'), 'utf8')
    );

    // Root locked down
    expect(rtdbRules.rules['.read']).toBe(false);
    expect(rtdbRules.rules['.write']).toBe(false);

    const sessionRules = rtdbRules.rules.snakeSessions.$roomCode;
    // Participant-only read (no unrestricted auth != null read)
    expect(sessionRules['.read']).toContain("data.child('meta/hostUid').val() === auth.uid");
    expect(sessionRules['.read']).toContain(
      "data.child('meta/participants/' + auth.uid).val() === true"
    );

    // Host-only meta & state writes
    expect(sessionRules.meta['.write']).toContain("newData.child('hostUid').val() === auth.uid");
    expect(sessionRules.state['.write']).toContain(
      "root.child('snakeSessions/' + $roomCode + '/meta/hostUid').val() === auth.uid"
    );

    // State validate must NOT require empty-able arrays (RTDB strips [] on write)
    const stateValidate: string = sessionRules.state['.validate'];
    expect(stateValidate).not.toContain("'winnerUids'");
    expect(stateValidate).not.toContain("'apples'");
    expect(stateValidate).not.toContain("'obstacles'");

    // Host can only clear inputs (cannot forge non-null player inputs)
    expect(sessionRules.inputs['.write']).toContain('!newData.exists()');

    // Player inputs require participant membership, self UID, in_progress status, and matching sessionId
    const playerInputWrite: string = sessionRules.inputs.$playerUid['.write'];
    const playerInputValidate: string = sessionRules.inputs.$playerUid['.validate'];
    expect(playerInputWrite).toContain('auth.uid === $playerUid');
    expect(playerInputWrite).toContain("meta/participants/' + auth.uid).val() === true");
    expect(playerInputWrite).toContain("meta/status').val() === 'in_progress'");
    expect(playerInputValidate).toContain("meta/sessionId').val()");
  });
});

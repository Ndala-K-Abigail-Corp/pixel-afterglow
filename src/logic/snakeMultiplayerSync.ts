/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Host-Authoritative Multiplayer Snake Synchronization Layer.
 *
 * Transport Architecture:
 * - Primary (Production): Firebase Realtime Database (`snakeSessions/{roomCode}`)
 *   over persistent WebSockets when `VITE_FIREBASE_DATABASE_URL` is configured:
 *   - `meta`: Host-managed session metadata & authorized participant roster
 *   - `state`: Host-authoritative `MultiplayerSnakeArenaState` snapshots
 *   - `inputs/{uid}`: Participant-owned steering inputs (`direction`, `seq`, `sessionId`)
 * - Fallback (Zero-Config): Cloud Firestore subcollections
 *   (`rooms/{roomCode}/snakeState/current` & `rooms/{roomCode}/snakeInputs/{uid}`)
 *   when `VITE_FIREBASE_DATABASE_URL` is not configured.
 *
 * Invariants:
 * - Single authoritative simulation runs on the room host.
 * - Non-host clients NEVER run an independent tick loop or declare an independent winner;
 *   they render the authoritative host snapshot and send only their own steering inputs.
 * - RTDB empty-array / null stripping is normalized on read so clients always receive
 *   complete, schema-safe `PublishedSnakeArenaDoc` objects.
 */

import {
  collection,
  doc,
  onSnapshot,
  setDoc,
  type Unsubscribe,
} from 'firebase/firestore';
import {
  ref as rtdbRef,
  set as rtdbSet,
  remove as rtdbRemove,
  onValue as rtdbOnValue,
} from 'firebase/database';
import {
  getFirestoreDb,
  getRealtimeDb,
  isFirebaseConfigured,
  isRealtimeDatabaseConfigured,
} from '../lib/firebase';
import { ROOMS_COLLECTION, normalizeRoomCode } from './multiplayerRoom';
import {
  MP_SNAKE_GRID_SIZE,
  type MultiplayerSnakeArenaState,
  type MultiplayerSnakePlayer,
} from '../backend/snakeRealtimeEngine';
import { isOppositeDirection, movePoint, type GridPoint, type SnakeDirection } from './snake';

export const SNAKE_STATE_SUBCOLLECTION = 'snakeState';
export const SNAKE_STATE_DOC_ID = 'current';
export const SNAKE_INPUTS_SUBCOLLECTION = 'snakeInputs';
export const SNAKE_RTDB_ROOT = 'snakeSessions';

export type SnakeSyncTransportKind = 'rtdb' | 'firestore' | 'offline';
export type SnakeRealtimeSessionStatus = 'waiting' | 'in_progress' | 'completed' | 'closed';

/**
 * Returns the active real-time transport for Multiplayer Snake:
 * - `'rtdb'` (Firebase Realtime Database WebSockets) when `VITE_FIREBASE_DATABASE_URL` is configured.
 * - `'firestore'` (Cloud Firestore subcollections) as automatic zero-config fallback.
 * - `'offline'` when Firebase is not configured.
 */
export function getActiveSnakeSyncTransport(): SnakeSyncTransportKind {
  if (!isFirebaseConfigured()) return 'offline';
  if (isRealtimeDatabaseConfigured()) return 'rtdb';
  return 'firestore';
}

/**
 * Wrap-aware shortest-modular-distance linear interpolation between two grid coordinates
 * for smooth 60 FPS canvas rendering.
 *
 * - Ordinary single-cell or multi-cell jumps (|delta| <= gridSize / 2) glide smoothly across
 *   all intermediate positions even when snapshots arrive after skipped ticks.
 * - True boundary wraparounds (|delta| > gridSize / 2, e.g. 25 -> 0 or 0 -> 25 on a 26x26
 *   arena) interpolate along the shortest toroidal edge path without streaking across the board.
 */
export function interpolateGridCoord(
  prev: number,
  target: number,
  alpha: number,
  gridSize: number
): number {
  const clampedAlpha = Math.max(0, Math.min(1, alpha));
  let delta = target - prev;
  const halfGrid = gridSize / 2;
  if (delta > halfGrid) {
    delta -= gridSize;
  } else if (delta < -halfGrid) {
    delta += gridSize;
  }
  const interpolated = prev + delta * clampedAlpha;
  return ((interpolated % gridSize) + gridSize) % gridSize;
}

/**
 * Publish every authoritative tick (coalesced in-flight by the publisher so slow
 * networks automatically skip intermediate frames without queueing backlog).
 */
export const SNAKE_SNAPSHOT_SYNC_EVERY_N_TICKS = 1;

/**
 * Maximum number of visual-only dead-reckoning steps a joined client may display
 * ahead of the last authoritative host snapshot while waiting for the next packet.
 */
export const MAX_VISUAL_PREDICTION_TICKS = 2;

export interface SnakeSessionMetaDoc {
  roomCode: string;
  sessionId: string;
  roundNumber: number;
  hostUid: string;
  participants: Record<string, true>;
  status: SnakeRealtimeSessionStatus;
  createdAt: number;
  updatedAt: number;
}

export interface SnakeDirectionInputDoc {
  uid: string;
  sessionId: string;
  direction: SnakeDirection;
  seq: number;
  updatedAt: number;
}

export type PublishedSnakeArenaDoc = MultiplayerSnakeArenaState & {
  hostUid?: string;
  /** Per-player highest input `seq` acknowledged and applied by the host for this session. */
  lastAppliedInputSeq?: Record<string, number>;
  updatedAt: number;
};

/**
 * Builds the RTDB session metadata document used to authorize participant reads/writes
 * and associate the real-time Snake transport with the Firestore room and round.
 */
export function buildSnakeSessionMetaDoc(params: {
  roomCode: string;
  sessionId: string;
  roundNumber: number;
  hostUid: string;
  playerOrder: string[];
  status: SnakeRealtimeSessionStatus;
  createdAt?: number;
  nowMs?: number;
}): SnakeSessionMetaDoc {
  const normalized = normalizeRoomCode(params.roomCode);
  const now = params.nowMs ?? Date.now();
  const createdAt = typeof params.createdAt === 'number' ? params.createdAt : now;
  const participants: Record<string, true> = {};
  if (params.hostUid) {
    participants[params.hostUid] = true;
  }
  for (const uid of params.playerOrder) {
    if (typeof uid === 'string' && uid.trim().length > 0) {
      participants[uid] = true;
    }
  }
  return {
    roomCode: normalized,
    sessionId: params.sessionId,
    roundNumber: Math.max(1, Math.floor(params.roundNumber || 1)),
    hostUid: params.hostUid,
    participants,
    status: params.status,
    createdAt,
    updatedAt: now,
  };
}

function isGridPoint(value: unknown): value is GridPoint {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    typeof (value as GridPoint).x === 'number' &&
    typeof (value as GridPoint).y === 'number'
  );
}

function normalizeGridPoints(raw: unknown): GridPoint[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(isGridPoint);
}

function normalizeDirection(value: unknown): SnakeDirection {
  if (value === 'up' || value === 'down' || value === 'left' || value === 'right') {
    return value;
  }
  return 'right';
}

/**
 * Normalizes a raw snapshot read from Firebase RTDB (or Firestore) into a complete
 * `PublishedSnakeArenaDoc`.
 *
 * Critical for Firebase RTDB: RTDB omits empty arrays (`[]`) and `null` fields when
 * serializing JSON (e.g., `winnerUids: []`, `completedAtMs: null`, `eliminatedAtTick: null`).
 * This normalizer restores all missing arrays/nullables so client rendering and winner logic
 * never encounter `undefined` properties.
 */
export function normalizeRtdbSnakeArenaState(raw: unknown): PublishedSnakeArenaDoc | null {
  if (!raw || typeof raw !== 'object') return null;
  const record = raw as Record<string, unknown>;
  if (typeof record.sessionId !== 'string' || typeof record.tick !== 'number') {
    return null;
  }

  const playerOrder = Array.isArray(record.playerOrder)
    ? record.playerOrder.filter((u): u is string => typeof u === 'string')
    : [];

  const rawSnakes =
    record.snakes && typeof record.snakes === 'object'
      ? (record.snakes as Record<string, unknown>)
      : {};

  const snakes: Record<string, MultiplayerSnakePlayer> = {};
  for (const [uidKey, rawSnake] of Object.entries(rawSnakes)) {
    if (!rawSnake || typeof rawSnake !== 'object') continue;
    const s = rawSnake as Record<string, unknown>;
    const direction = normalizeDirection(s.direction);
    snakes[uidKey] = {
      uid: typeof s.uid === 'string' ? s.uid : uidKey,
      username: typeof s.username === 'string' ? s.username : 'Player',
      color: typeof s.color === 'string' ? s.color : '#56E0CB',
      segments: normalizeGridPoints(s.segments),
      direction,
      queuedDirection: normalizeDirection(s.queuedDirection ?? direction),
      directionQueue: Array.isArray(s.directionQueue)
        ? s.directionQueue.map(normalizeDirection)
        : [],
      pendingGrowth: typeof s.pendingGrowth === 'number' ? s.pendingGrowth : 0,
      score: typeof s.score === 'number' ? s.score : 0,
      applesCollected: typeof s.applesCollected === 'number' ? s.applesCollected : 0,
      snakesEaten: typeof s.snakesEaten === 'number' ? s.snakesEaten : 0,
      alive: Boolean(s.alive),
      eliminatedAtTick: typeof s.eliminatedAtTick === 'number' ? s.eliminatedAtTick : null,
      eliminationReason: typeof s.eliminationReason === 'string' ? s.eliminationReason : null,
      placement: typeof s.placement === 'number' ? s.placement : null,
    };
  }

  let lastAppliedInputSeq: Record<string, number> | undefined;
  if (record.lastAppliedInputSeq && typeof record.lastAppliedInputSeq === 'object') {
    const cleaned: Record<string, number> = {};
    for (const [k, v] of Object.entries(record.lastAppliedInputSeq as Record<string, unknown>)) {
      if (typeof v === 'number' && Number.isFinite(v) && v >= 0) {
        cleaned[k] = v;
      }
    }
    if (Object.keys(cleaned).length > 0) {
      lastAppliedInputSeq = cleaned;
    }
  }

  return {
    sessionId: record.sessionId,
    roundNumber: typeof record.roundNumber === 'number' ? record.roundNumber : 1,
    gridSize: typeof record.gridSize === 'number' ? record.gridSize : MP_SNAKE_GRID_SIZE,
    tick: record.tick,
    snakes,
    playerOrder,
    apples: normalizeGridPoints(record.apples),
    obstacles: normalizeGridPoints(record.obstacles),
    status: record.status === 'completed' ? 'completed' : 'in_progress',
    winnerUids: Array.isArray(record.winnerUids)
      ? record.winnerUids.filter((u): u is string => typeof u === 'string')
      : [],
    isDraw: Boolean(record.isDraw),
    startedAtMs: typeof record.startedAtMs === 'number' ? record.startedAtMs : 0,
    completedAtMs: typeof record.completedAtMs === 'number' ? record.completedAtMs : null,
    ...(typeof record.hostUid === 'string' ? { hostUid: record.hostUid } : {}),
    ...(lastAppliedInputSeq ? { lastAppliedInputSeq } : {}),
    updatedAt: typeof record.updatedAt === 'number' ? record.updatedAt : Date.now(),
  };
}

export interface PendingLocalSnakeInput {
  uid: string;
  sessionId: string;
  direction: SnakeDirection;
  seq: number;
}

/**
 * Determines whether a joined player should clear their locally pending directional
 * input upon receiving an authoritative host snapshot.
 *
 * Prevents older in-flight snapshots (published before the host processed the player's
 * input) from prematurely wiping local directional feedback.
 */
export function shouldClearPendingLocalInput(
  pending: PendingLocalSnakeInput | null,
  incoming: PublishedSnakeArenaDoc
): boolean {
  if (!pending) return true;
  if (incoming.sessionId !== pending.sessionId) return true;
  if (incoming.status !== 'in_progress') return true;
  if (!incoming.snakes[pending.uid]?.alive) return true;
  const ackSeq = incoming.lastAppliedInputSeq?.[pending.uid] ?? 0;
  return ackSeq >= pending.seq;
}

/**
 * Determines whether a client should accept an incoming authoritative Snake snapshot.
 * Prevents stale snapshots, wrong-session updates, or post-completion regressions
 * from overwriting newer authoritative state.
 */
export function shouldAcceptAuthoritativeSnakeState(
  current: MultiplayerSnakeArenaState | null,
  incoming: MultiplayerSnakeArenaState | null,
  expectedSessionId: string
): boolean {
  if (!incoming || incoming.sessionId !== expectedSessionId) {
    return false;
  }
  if (!current || current.sessionId !== expectedSessionId) {
    return true;
  }
  if (incoming.tick < current.tick) {
    return false;
  }
  if (current.status === 'completed' && incoming.status !== 'completed') {
    return false;
  }
  if (incoming.tick === current.tick && incoming.status === current.status) {
    return false;
  }
  return true;
}

/**
 * Determines whether the host should publish the latest authoritative tick snapshot.
 * Publishes immediately on initial state, match completion, turns, apple pickups,
 * or eliminations, and every `SNAKE_SNAPSHOT_SYNC_EVERY_N_TICKS` ticks while cruising.
 */
export function shouldPublishSnakeSnapshot(
  prev: MultiplayerSnakeArenaState | null,
  next: MultiplayerSnakeArenaState
): boolean {
  if (!prev || prev.sessionId !== next.sessionId) {
    return true;
  }
  if (next.status === 'completed' && prev.status !== 'completed') {
    return true;
  }
  if (next.tick % SNAKE_SNAPSHOT_SYNC_EVERY_N_TICKS === 0) {
    return true;
  }
  for (const uid of next.playerOrder) {
    const prevSnake = prev.snakes[uid];
    const nextSnake = next.snakes[uid];
    if (!prevSnake || !nextSnake) {
      return true;
    }
    if (
      prevSnake.direction !== nextSnake.direction ||
      prevSnake.score !== nextSnake.score ||
      prevSnake.applesCollected !== nextSnake.applesCollected ||
      prevSnake.alive !== nextSnake.alive
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Produces a strictly visual-only dead-reckoned frame for a joined client between
 * authoritative host snapshots so movement stays smooth (~135ms/cell) across
 * network jitter.
 *
 * Authoritative invariants preserved:
 * - Bounded to at most `MAX_VISUAL_PREDICTION_TICKS` steps ahead of `base`.
 * - NEVER mutates `tick`, `status`, `alive`, `score`, `apples`, `winnerUids`, or `isDraw`.
 * - NEVER performs collision elimination or game-over evaluation.
 */
export function advanceVisualSnakeFrame(
  base: MultiplayerSnakeArenaState,
  stepsAhead: number,
  localVisualOverride?: { uid: string; direction: SnakeDirection } | null
): MultiplayerSnakeArenaState {
  if (base.status !== 'in_progress') {
    return base;
  }
  const clampedSteps = Math.max(0, Math.min(MAX_VISUAL_PREDICTION_TICKS, Math.floor(stepsAhead)));
  if (clampedSteps === 0) {
    return base;
  }

  const nextSnakes: MultiplayerSnakeArenaState['snakes'] = {};
  for (const uid of base.playerOrder) {
    const snake = base.snakes[uid];
    if (!snake || !snake.alive || snake.segments.length === 0) {
      nextSnakes[uid] = snake;
      continue;
    }

    let dir = snake.direction;
    if (
      localVisualOverride &&
      localVisualOverride.uid === uid &&
      !isOppositeDirection(snake.direction, localVisualOverride.direction)
    ) {
      dir = localVisualOverride.direction;
    }

    const segments = [...snake.segments];
    for (let step = 0; step < clampedSteps; step++) {
      const rawNext = movePoint(segments[0], dir);
      const wrappedHead = {
        x: ((rawNext.x % base.gridSize) + base.gridSize) % base.gridSize,
        y: ((rawNext.y % base.gridSize) + base.gridSize) % base.gridSize,
      };
      segments.unshift(wrappedHead);
      segments.pop();
    }

    nextSnakes[uid] = {
      ...snake,
      direction: dir,
      segments,
    };
  }

  return {
    ...base,
    snakes: nextSnakes,
  };
}

/**
 * Host initializes or updates the RTDB session metadata (`snakeSessions/{roomCode}/meta`)
 * and optionally clears stale `inputs` from previous rounds.
 *
 * Safe no-op when running on Firestore fallback or offline test mode.
 */
export async function initializeSnakeRealtimeSession(params: {
  roomCode: string;
  sessionId: string;
  roundNumber: number;
  hostUid: string;
  playerOrder: string[];
  status: SnakeRealtimeSessionStatus;
  createdAt?: number;
  clearInputs?: boolean;
}): Promise<void> {
  if (!isFirebaseConfigured()) return;
  const normalized = normalizeRoomCode(params.roomCode);
  if (!normalized || !params.hostUid) return;

  const rtdb = getRealtimeDb();
  if (!rtdb) return;

  const metaDoc = buildSnakeSessionMetaDoc({
    roomCode: normalized,
    sessionId: params.sessionId,
    roundNumber: params.roundNumber,
    hostUid: params.hostUid,
    playerOrder: params.playerOrder,
    status: params.status,
    createdAt: params.createdAt,
  });

  await rtdbSet(rtdbRef(rtdb, `${SNAKE_RTDB_ROOT}/${normalized}/meta`), metaDoc);

  if (params.clearInputs) {
    await rtdbRemove(rtdbRef(rtdb, `${SNAKE_RTDB_ROOT}/${normalized}/inputs`)).catch(() => {
      // Clearing inputs is best-effort (node may not exist yet)
    });
  }
}

/**
 * Host publishes the latest authoritative Multiplayer Snake arena snapshot
 * (RTDB WebSocket when configured, otherwise `rooms/{roomCode}/snakeState/current`).
 */
export async function publishAuthoritativeSnakeState(
  roomCode: string,
  state: MultiplayerSnakeArenaState,
  hostUid?: string,
  lastAppliedInputSeq?: Record<string, number>
): Promise<void> {
  if (!isFirebaseConfigured()) return;
  const normalized = normalizeRoomCode(roomCode);
  if (!normalized) return;

  const hasAckMap =
    Boolean(lastAppliedInputSeq) && Object.keys(lastAppliedInputSeq ?? {}).length > 0;

  const payload: PublishedSnakeArenaDoc = {
    ...state,
    ...(hostUid ? { hostUid } : {}),
    ...(hasAckMap ? { lastAppliedInputSeq } : {}),
    updatedAt: Date.now(),
  };

  const rtdb = getRealtimeDb();
  if (rtdb) {
    await rtdbSet(rtdbRef(rtdb, `${SNAKE_RTDB_ROOT}/${normalized}/state`), payload);
    return;
  }

  const db = getFirestoreDb();
  const stateRef = doc(
    db,
    ROOMS_COLLECTION,
    normalized,
    SNAKE_STATE_SUBCOLLECTION,
    SNAKE_STATE_DOC_ID
  );
  await setDoc(stateRef, payload);
}

/**
 * Non-host (and reconnecting) participants subscribe to the host's authoritative
 * Snake arena state (RTDB WebSocket when configured, otherwise Firestore subcollection).
 *
 * Includes bounded retry on transient RTDB startup permission timing (e.g., if a
 * joined client attaches just milliseconds before the host's `meta` write settles).
 */
export function subscribeToAuthoritativeSnakeState(
  roomCode: string,
  callbacks: {
    onState: (state: PublishedSnakeArenaDoc) => void;
    onError?: (err: Error) => void;
  }
): Unsubscribe {
  if (!isFirebaseConfigured()) {
    return () => {};
  }
  const normalized = normalizeRoomCode(roomCode);
  if (!normalized) {
    return () => {};
  }

  const rtdb = getRealtimeDb();
  if (rtdb) {
    let active = true;
    let retryCount = 0;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let currentUnsub: Unsubscribe = () => {};
    const stateRef = rtdbRef(rtdb, `${SNAKE_RTDB_ROOT}/${normalized}/state`);

    const attach = () => {
      if (!active) return;
      currentUnsub = rtdbOnValue(
        stateRef,
        (snap) => {
          retryCount = 0;
          if (!snap.exists()) return;
          const normalizedState = normalizeRtdbSnakeArenaState(snap.val());
          if (normalizedState) {
            callbacks.onState(normalizedState);
          }
        },
        (error) => {
          const isPermissionRace =
            typeof error?.message === 'string' &&
            error.message.toLowerCase().includes('permission_denied');
          if (active && isPermissionRace && retryCount < 4) {
            retryCount += 1;
            retryTimer = setTimeout(attach, 250 * retryCount);
            return;
          }
          callbacks.onError?.(error);
        }
      );
    };

    attach();

    return () => {
      active = false;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      currentUnsub();
    };
  }

  const db = getFirestoreDb();
  const stateRef = doc(
    db,
    ROOMS_COLLECTION,
    normalized,
    SNAKE_STATE_SUBCOLLECTION,
    SNAKE_STATE_DOC_ID
  );

  return onSnapshot(
    stateRef,
    (snap) => {
      if (!snap.exists()) return;
      const normalizedState = normalizeRtdbSnakeArenaState(snap.data());
      if (normalizedState) {
        callbacks.onState(normalizedState);
      }
    },
    (error) => {
      callbacks.onError?.(error);
    }
  );
}

/**
 * Participant submits their own direction input (RTDB WebSocket when configured,
 * otherwise `rooms/{roomCode}/snakeInputs/{uid}`).
 */
export async function submitSnakeDirectionInput(
  roomCode: string,
  input: SnakeDirectionInputDoc
): Promise<void> {
  if (!isFirebaseConfigured()) return;
  const normalized = normalizeRoomCode(roomCode);
  if (!normalized || !input.uid) return;

  const rtdb = getRealtimeDb();
  if (rtdb) {
    await rtdbSet(rtdbRef(rtdb, `${SNAKE_RTDB_ROOT}/${normalized}/inputs/${input.uid}`), input);
    return;
  }

  const db = getFirestoreDb();
  const inputRef = doc(
    db,
    ROOMS_COLLECTION,
    normalized,
    SNAKE_INPUTS_SUBCOLLECTION,
    input.uid
  );
  await setDoc(inputRef, input);
}

/**
 * Host subscribes to per-player steering inputs for the active session
 * (RTDB WebSocket when configured, otherwise `rooms/{roomCode}/snakeInputs`).
 */
export function subscribeToSnakeDirectionInputs(
  roomCode: string,
  callbacks: {
    onInputs: (inputs: SnakeDirectionInputDoc[]) => void;
    onError?: (err: Error) => void;
  }
): Unsubscribe {
  if (!isFirebaseConfigured()) {
    return () => {};
  }
  const normalized = normalizeRoomCode(roomCode);
  if (!normalized) {
    return () => {};
  }

  const rtdb = getRealtimeDb();
  if (rtdb) {
    const inputsRef = rtdbRef(rtdb, `${SNAKE_RTDB_ROOT}/${normalized}/inputs`);
    return rtdbOnValue(
      inputsRef,
      (snap) => {
        if (!snap.exists()) return;
        const val = snap.val() as Record<string, SnakeDirectionInputDoc> | null;
        if (!val || typeof val !== 'object') return;
        const inputs = Object.values(val).filter(
          (d): d is SnakeDirectionInputDoc =>
            Boolean(
              d &&
                typeof d.uid === 'string' &&
                typeof d.sessionId === 'string' &&
                typeof d.seq === 'number'
            )
        );
        callbacks.onInputs(inputs);
      },
      (error) => {
        callbacks.onError?.(error);
      }
    );
  }

  const db = getFirestoreDb();
  const inputsCol = collection(
    db,
    ROOMS_COLLECTION,
    normalized,
    SNAKE_INPUTS_SUBCOLLECTION
  );

  return onSnapshot(
    inputsCol,
    (snap) => {
      const inputs: SnakeDirectionInputDoc[] = [];
      snap.forEach((docSnap) => {
        const data = docSnap.data() as SnakeDirectionInputDoc;
        if (
          data &&
          typeof data.uid === 'string' &&
          typeof data.sessionId === 'string' &&
          typeof data.seq === 'number'
        ) {
          inputs.push(data);
        }
      });
      callbacks.onInputs(inputs);
    },
    (error) => {
      callbacks.onError?.(error);
    }
  );
}

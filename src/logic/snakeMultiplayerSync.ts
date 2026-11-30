/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Host-Authoritative Multiplayer Snake Synchronization Layer (Firestore Subcollections).
 *
 * Architecture:
 * - Single authoritative simulation runs on the room host.
 * - Host publishes authoritative `MultiplayerSnakeArenaState` snapshots to
 *   `rooms/{roomCode}/snakeState/current` on state-changing events (turns, apples,
 *   eliminations, match completion) and on a controlled tick cadence.
 * - Each participant writes ONLY their own direction input to
 *   `rooms/{roomCode}/snakeInputs/{uid}` when they actually change direction.
 * - Non-host clients NEVER run an independent tick loop or declare an independent winner;
 *   they render the authoritative host snapshot and send only their own steering inputs.
 */

import {
  collection,
  doc,
  onSnapshot,
  setDoc,
  type Unsubscribe,
} from 'firebase/firestore';
import { getFirestoreDb, isFirebaseConfigured } from '../lib/firebase';
import { ROOMS_COLLECTION, normalizeRoomCode } from './multiplayerRoom';
import type { MultiplayerSnakeArenaState } from '../backend/snakeRealtimeEngine';
import { isOppositeDirection, movePoint, type SnakeDirection } from './snake';

export const SNAKE_STATE_SUBCOLLECTION = 'snakeState';
export const SNAKE_STATE_DOC_ID = 'current';
export const SNAKE_INPUTS_SUBCOLLECTION = 'snakeInputs';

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

export interface SnakeDirectionInputDoc {
  uid: string;
  sessionId: string;
  direction: SnakeDirection;
  seq: number;
  updatedAt: number;
}

export type PublishedSnakeArenaDoc = MultiplayerSnakeArenaState & {
  updatedAt: number;
};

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
 * Firestore network jitter.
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
 * Host publishes the latest authoritative Multiplayer Snake arena snapshot
 * to `rooms/{roomCode}/snakeState/current`.
 */
export async function publishAuthoritativeSnakeState(
  roomCode: string,
  state: MultiplayerSnakeArenaState
): Promise<void> {
  if (!isFirebaseConfigured()) return;
  const normalized = normalizeRoomCode(roomCode);
  if (!normalized) return;

  const db = getFirestoreDb();
  const stateRef = doc(
    db,
    ROOMS_COLLECTION,
    normalized,
    SNAKE_STATE_SUBCOLLECTION,
    SNAKE_STATE_DOC_ID
  );
  const payload: PublishedSnakeArenaDoc = {
    ...state,
    updatedAt: Date.now(),
  };
  await setDoc(stateRef, payload);
}

/**
 * Non-host (and reconnecting) participants subscribe to the host's authoritative
 * Snake arena state at `rooms/{roomCode}/snakeState/current`.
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
      const data = snap.data() as PublishedSnakeArenaDoc;
      if (data && typeof data.sessionId === 'string' && typeof data.tick === 'number') {
        callbacks.onState(data);
      }
    },
    (error) => {
      callbacks.onError?.(error);
    }
  );
}

/**
 * Participant submits their own direction input to `rooms/{roomCode}/snakeInputs/{uid}`.
 * Each player writes only to their own UID document so concurrent players never overwrite
 * each other's steering inputs.
 */
export async function submitSnakeDirectionInput(
  roomCode: string,
  input: SnakeDirectionInputDoc
): Promise<void> {
  if (!isFirebaseConfigured()) return;
  const normalized = normalizeRoomCode(roomCode);
  if (!normalized || !input.uid) return;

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
 * Host subscribes to `rooms/{roomCode}/snakeInputs` to receive validated steering inputs
 * from all participants for the active session.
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

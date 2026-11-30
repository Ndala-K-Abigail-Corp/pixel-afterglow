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
import type { SnakeDirection } from './snake';

export const SNAKE_STATE_SUBCOLLECTION = 'snakeState';
export const SNAKE_STATE_DOC_ID = 'current';
export const SNAKE_INPUTS_SUBCOLLECTION = 'snakeInputs';

/**
 * Periodic snapshot publish cadence in ticks when snakes are cruising straight
 * without turns, apples, or eliminations (~270ms at 135ms/tick).
 */
export const SNAKE_SNAPSHOT_SYNC_EVERY_N_TICKS = 2;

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

/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useCallback, useRef } from 'react';
import {
  Trophy,
  RotateCcw,
  Crown,
  AlertTriangle,
  Skull,
  ShieldCheck,
  Loader2,
} from 'lucide-react';
import { useMultiplayerRoom } from '../../hooks/useMultiplayerRoom';
import { MultiplayerLobbyAndWaitingRoom } from '../multiplayer/MultiplayerLobbyAndWaitingRoom';
import { RoomSocialBar } from '../multiplayer/RoomSocialBar';
import {
  getUserFriendlyMultiplayerError,
  returnRoomToWaiting,
  togglePlayerReady,
} from '../../logic/multiplayerRoom';
import {
  buildSnakeMultiplayerSessionId,
  createSharedMultiplayerSnakeArenaFromRoom,
  MP_SNAKE_TICK_MS,
  queueMultiplayerSnakeDirection,
  stepMultiplayerSnakeTick,
  type MultiplayerSnakeArenaState,
} from '../../backend/snakeRealtimeEngine';
import type { SnakeDirection } from '../../logic/snake';
import {
  detectSwipeDirection,
  type TouchPoint,
} from '../../logic/snakeTouchControls';
import { SnakeArenaCanvas } from './SnakeArenaCanvas';
import { ArcadeLevelBadge } from '../common/ArcadeLevelBadge';
import { usePlayerLevelBadges } from '../../hooks/usePlayerLevelBadges';
import { useAudio } from '../../context/AudioContext';
import { useAuth } from '../../context/AuthContext';
import {
  completeSnakeMultiplayerRoom,
  recordVerifiedMultiplayerMatchForPlayer,
  startSnakeMultiplayerRoom,
} from '../../logic/matchRecording';
import {
  getActiveSnakeSyncTransport,
  initializeSnakeRealtimeSession,
  publishAuthoritativeSnakeState,
  shouldAcceptAuthoritativeSnakeState,
  shouldClearPendingLocalInput,
  shouldPublishSnakeSnapshot,
  submitSnakeDirectionInput,
  subscribeToAuthoritativeSnakeState,
  subscribeToSnakeDirectionInputs,
  type PendingLocalSnakeInput,
} from '../../logic/snakeMultiplayerSync';
import { isOppositeDirection } from '../../logic/snake';

export interface SnakeMultiplayerViewProps {
  onBackToHome: () => void;
}

/**
 * Multiplayer Snake (2–10 Players) integrated with the universal waiting-room lifecycle.
 *
 * Control Plane: Firestore (`rooms/{roomCode}`) handles room creation, 2–10 player
 * invitations, ready status, host start, room chat, reactions, and post-round return
 * to the waiting room.
 * High-Frequency Data Plane: Uses `snakeRealtimeEngine` authoritative tick state
 * (never writes per-tick movement into Firestore).
 */
export const SnakeMultiplayerView: React.FC<SnakeMultiplayerViewProps> = () => {
  const { playClick, playWin } = useAudio();
  const { profile, isSignedInAccount } = useAuth();
  const {
    room,
    uid,
    isHost,
    isLoading,
    isReconnecting,
    isSynchronizing,
    isConnected,
    error,
    preferredNickname,
    invitedRoomCode,
    invitationStatus,
    invitationRoomInfo,
    dismissInvitation,
    createRoom,
    joinRoom,
    leaveRoom,
    closeRoom,
    syncRoom,
    clearError,
  } = useMultiplayerRoom('snake', true);

  const [actionError, setActionError] = useState<string | null>(null);
  const [arena, setArena] = useState<MultiplayerSnakeArenaState | null>(null);
  const [localPendingDirection, setLocalPendingDirection] = useState<{
    uid: string;
    direction: SnakeDirection;
  } | null>(null);
  const levelBadges = usePlayerLevelBadges(arena?.playerOrder ?? room?.playerOrder ?? []);
  const [isReturningToWaiting, setIsReturningToWaiting] = useState<boolean>(false);
  const recordedSnakeSessionRef = useRef<string | null>(null);
  const completedHostSessionRef = useRef<string | null>(null);
  const completionPromiseRef = useRef<Promise<void> | null>(null);
  const recordingPromiseRef = useRef<Promise<void> | null>(null);
  const authoritativeArenaRef = useRef<MultiplayerSnakeArenaState | null>(null);
  const arenaRef = useRef<MultiplayerSnakeArenaState | null>(null);
  arenaRef.current = arena;
  const localPendingDirRef = useRef<PendingLocalSnakeInput | null>(null);
  const inputSeqRef = useRef<number>(0);
  const lastAppliedInputSeqRef = useRef<Record<string, number>>({});
  const lastPublishedArenaRef = useRef<MultiplayerSnakeArenaState | null>(null);
  const lastPublishedMetaRef = useRef<{ sessionId: string; tick: number; completed: boolean } | null>(null);
  const inFlightPublishesRef = useRef<number>(0);
  const pendingPublishRef = useRef<{
    roomCode: string;
    state: MultiplayerSnakeArenaState;
    hostUid?: string;
    lastAppliedInputSeq: Record<string, number>;
  } | null>(null);
  const touchGestureRef = useRef<{
    start: TouchPoint;
    lastDirection: SnakeDirection | null;
    handledInMove: boolean;
  } | null>(null);

  // Safe pipelined host snapshot publisher:
  // - On RTDB WebSockets (ordered single-socket transport), allows up to 4 in-flight
  //   writes so the host publishes smoothly at the 135ms tick cadence even over 300ms+ RTT,
  //   while coalescing into latest-state-only if the network stalls.
  // - On Firestore fallback, stays strictly serial (1 in-flight write) with latest-state coalescing.
  // - Enforces monotonic (sessionId, tick, completed) ordering so older snapshots never overwrite newer ones.
  const schedulePublishState = useCallback(
    (roomCode: string, state: MultiplayerSnakeArenaState, hostUid?: string) => {
      const prevMeta = lastPublishedMetaRef.current;
      if (
        prevMeta &&
        prevMeta.sessionId === state.sessionId &&
        (prevMeta.completed ||
          state.tick < prevMeta.tick ||
          (state.tick === prevMeta.tick && state.status !== 'completed'))
      ) {
        return;
      }

      const ackSnapshot = { ...lastAppliedInputSeqRef.current };
      const maxConcurrent = getActiveSnakeSyncTransport() === 'rtdb' ? 4 : 1;

      const dispatch = (job: {
        roomCode: string;
        state: MultiplayerSnakeArenaState;
        hostUid?: string;
        lastAppliedInputSeq: Record<string, number>;
      }) => {
        lastPublishedArenaRef.current = job.state;
        lastPublishedMetaRef.current = {
          sessionId: job.state.sessionId,
          tick: job.state.tick,
          completed: job.state.status === 'completed',
        };
        inFlightPublishesRef.current += 1;

        void publishAuthoritativeSnakeState(
          job.roomCode,
          job.state,
          job.hostUid,
          job.lastAppliedInputSeq
        )
          .catch(() => {
            // Transient publish error should never crash or kick players
          })
          .finally(() => {
            inFlightPublishesRef.current = Math.max(0, inFlightPublishesRef.current - 1);
            const queued = pendingPublishRef.current;
            if (queued && inFlightPublishesRef.current < maxConcurrent) {
              pendingPublishRef.current = null;
              dispatch(queued);
            }
          });
      };

      const job = { roomCode, state, hostUid, lastAppliedInputSeq: ackSnapshot };
      if (state.status === 'completed' || inFlightPublishesRef.current < maxConcurrent) {
        pendingPublishRef.current = null;
        dispatch(job);
      } else {
        // Coalesce to latest state only (never accumulate an obsolete backlog)
        pendingPublishRef.current = job;
      }
    },
    []
  );

  const handleToggleReady = async (nextReady: boolean) => {
    if (!room) return;
    setActionError(null);
    try {
      const updated = await togglePlayerReady(room.roomCode, nextReady);
      syncRoom?.(updated);
    } catch (err) {
      setActionError(getUserFriendlyMultiplayerError(err, 'game-action'));
    }
  };

  const handleStartGame = async () => {
    if (!room || !isHost) return;
    if (room.playerOrder.length < 2) {
      setActionError('At least 2 players are required to start Multiplayer Snake.');
      return;
    }
    playClick();
    setActionError(null);

    // Pre-authorize current participants in RTDB `meta` BEFORE Firestore transitions
    // the room to `in_progress`, eliminating any startup PERMISSION_DENIED race on guests.
    const preRoundNumber = Math.max(1, Math.floor(room.roundNumber ?? 1));
    await initializeSnakeRealtimeSession({
      roomCode: room.roomCode,
      sessionId: `pending_${room.roomCode}_r${preRoundNumber}`,
      roundNumber: preRoundNumber,
      hostUid: room.hostUid,
      playerOrder: room.playerOrder,
      status: 'waiting',
      createdAt: room.createdAt,
      clearInputs: true,
    }).catch(() => {
      // Non-fatal: Firestore fallback or guest retry handles transient RTDB errors
    });

    let activeRoom: typeof room;
    try {
      const started = await startSnakeMultiplayerRoom(room.roomCode);
      if (started) {
        activeRoom = started;
        syncRoom?.(started);
      } else {
        // Offline / unconfigured Firebase fallback (e.g., local test mode)
        const nowMs = Date.now();
        activeRoom = {
          ...room,
          status: 'in_progress',
          currentTurnUid: room.playerOrder[0] ?? null,
          startedAt: nowMs,
          completedAt: null,
          lastActivityAt: nowMs,
        };
        syncRoom?.(activeRoom);
      }
    } catch (err) {
      setActionError(getUserFriendlyMultiplayerError(err, 'start-game'));
      return;
    }

    recordedSnakeSessionRef.current = null;
    completedHostSessionRef.current = null;
    completionPromiseRef.current = null;
    recordingPromiseRef.current = null;
    inputSeqRef.current = 0;
    lastAppliedInputSeqRef.current = {};
    lastPublishedArenaRef.current = null;
    lastPublishedMetaRef.current = null;
    pendingPublishRef.current = null;
    localPendingDirRef.current = null;
    setLocalPendingDirection(null);
    const freshArena = createSharedMultiplayerSnakeArenaFromRoom(activeRoom);
    authoritativeArenaRef.current = freshArena;
    setArena(freshArena);

    // Commit active session metadata in RTDB (`status: 'in_progress'`, exact `sessionId`,
    // and clean `inputs`) before publishing the first authoritative tick snapshot.
    await initializeSnakeRealtimeSession({
      roomCode: activeRoom.roomCode,
      sessionId: freshArena.sessionId,
      roundNumber: freshArena.roundNumber,
      hostUid: activeRoom.hostUid,
      playerOrder: activeRoom.playerOrder,
      status: 'in_progress',
      createdAt: activeRoom.createdAt,
      clearInputs: true,
    }).catch(() => {
      // Transient RTDB meta write error must not crash the host
    });

    schedulePublishState(activeRoom.roomCode, freshArena, activeRoom.hostUid);
  };

  // Synchronize local Snake arena lifecycle with authoritative Firestore room status
  // so non-host participants and reconnecting players transition seamlessly into the
  // same active match when the host starts, and return together when the host resets.
  useEffect(() => {
    if (!room) {
      authoritativeArenaRef.current = null;
      localPendingDirRef.current = null;
      setLocalPendingDirection(null);
      lastPublishedArenaRef.current = null;
      lastPublishedMetaRef.current = null;
      pendingPublishRef.current = null;
      setArena(null);
      return;
    }

    if (room.status === 'waiting') {
      authoritativeArenaRef.current = null;
      localPendingDirRef.current = null;
      setLocalPendingDirection(null);
      lastPublishedArenaRef.current = null;
      lastPublishedMetaRef.current = null;
      pendingPublishRef.current = null;
      completedHostSessionRef.current = null;
      setArena((prev) => (prev ? null : prev));
      return;
    }

    if (room.status === 'in_progress' && room.playerOrder.length >= 2) {
      const roundNumber = Math.max(1, Math.floor(room.roundNumber ?? 1));
      const startedAtMs = room.startedAt ?? room.lastActivityAt ?? Date.now();
      const expectedSessionId = buildSnakeMultiplayerSessionId(
        room.roomCode,
        roundNumber,
        startedAtMs
      );

      setArena((prev) => {
        if (prev && prev.sessionId === expectedSessionId) {
          return prev;
        }
        recordedSnakeSessionRef.current = null;
        completedHostSessionRef.current = null;
        completionPromiseRef.current = null;
        recordingPromiseRef.current = null;
        inputSeqRef.current = 0;
        lastAppliedInputSeqRef.current = {};
        lastPublishedArenaRef.current = null;
        lastPublishedMetaRef.current = null;
        pendingPublishRef.current = null;
        localPendingDirRef.current = null;
        setLocalPendingDirection(null);
        const fresh = createSharedMultiplayerSnakeArenaFromRoom(room);
        authoritativeArenaRef.current = fresh;
        return fresh;
      });
    }
  }, [
    room?.roomCode,
    room?.status,
    room?.startedAt,
    room?.roundNumber,
    room?.playerOrder.length,
    room,
  ]);

  const handleReturnToWaiting = async () => {
    if (!room || !isHost) {
      return;
    }
    playClick();
    setIsReturningToWaiting(true);
    setActionError(null);
    try {
      // Wait for any in-flight completion and leaderboard recording writes before returning to waiting
      if (completionPromiseRef.current) {
        await completionPromiseRef.current.catch(() => {});
      }
      if (recordingPromiseRef.current) {
        await recordingPromiseRef.current.catch(() => {});
      }

      // If Firestore room is still in_progress while arena has completed, finalize completion first
      if (room.status === 'in_progress' && arena && arena.status === 'completed') {
        const scores: Record<string, number> = {};
        for (const pUid of arena.playerOrder) {
          scores[pUid] = arena.snakes[pUid]?.score ?? 0;
        }
        const completedRoom = await completeSnakeMultiplayerRoom(room.roomCode, {
          sessionId: arena.sessionId,
          roundNumber: arena.roundNumber,
          winnerUids: arena.winnerUids,
          isDraw: arena.isDraw,
          scores,
          completedAt: arena.completedAtMs ?? Date.now(),
        });
        if (completedRoom) {
          syncRoom?.(completedRoom);
        }
      }

      const waiting = await returnRoomToWaiting(room.roomCode);
      void initializeSnakeRealtimeSession({
        roomCode: waiting.roomCode,
        sessionId: arena?.sessionId ?? `waiting_${waiting.roomCode}_r${waiting.roundNumber ?? 1}`,
        roundNumber: Math.max(1, Math.floor(waiting.roundNumber ?? 1)),
        hostUid: waiting.hostUid,
        playerOrder: waiting.playerOrder,
        status: 'waiting',
        createdAt: waiting.createdAt,
        clearInputs: true,
      }).catch(() => {});
      syncRoom?.(waiting);
      authoritativeArenaRef.current = null;
      localPendingDirRef.current = null;
      setLocalPendingDirection(null);
      setArena(null);
    } catch (err) {
      setActionError(getUserFriendlyMultiplayerError(err, 'rematch'));
    } finally {
      setIsReturningToWaiting(false);
    }
  };

  // HOST ONLY: Persist authoritative completed Snake match result to Firestore `rooms/{roomCode}`
  useEffect(() => {
    if (!isHost || !arena || arena.status !== 'completed' || !room) return;
    if (completedHostSessionRef.current === arena.sessionId) return;
    completedHostSessionRef.current = arena.sessionId;

    const completedAt = arena.completedAtMs ?? Date.now();
    const scores: Record<string, number> = {};
    for (const pUid of arena.playerOrder) {
      scores[pUid] = arena.snakes[pUid]?.score ?? 0;
    }

    const persistRoomCompletion = async () => {
      try {
        void initializeSnakeRealtimeSession({
          roomCode: room.roomCode,
          sessionId: arena.sessionId,
          roundNumber: arena.roundNumber,
          hostUid: room.hostUid,
          playerOrder: room.playerOrder,
          status: 'completed',
          createdAt: room.createdAt,
        }).catch(() => {});

        const completedRoom = await completeSnakeMultiplayerRoom(room.roomCode, {
          sessionId: arena.sessionId,
          roundNumber: arena.roundNumber,
          winnerUids: arena.winnerUids,
          isDraw: arena.isDraw,
          scores,
          completedAt,
        });
        if (completedRoom) {
          syncRoom?.(completedRoom);
        } else {
          completedHostSessionRef.current = null;
        }
      } catch {
        // Allow retry if handleReturnToWaiting or next effect runs
        completedHostSessionRef.current = null;
      }
    };

    completionPromiseRef.current = persistRoomCompletion();
  }, [isHost, arena, room, syncRoom]);

  // ALL REGISTERED PARTICIPANTS (Host + Non-Host): Record verified multiplayer Snake match
  // ONLY once Firestore `rooms/{roomCode}` has committed `status === 'completed'` with
  // `snakeMatchResult` (matching Memory Match & Tic-Tac-Toe so Firestore rules validate cleanly).
  useEffect(() => {
    if (!room || room.status !== 'completed' || !room.snakeMatchResult || !uid) return;
    if (!isSignedInAccount || !profile) return;
    const matchResult = room.snakeMatchResult;
    if (recordedSnakeSessionRef.current === matchResult.sessionId) return;

    const myOutcome = matchResult.isDraw
      ? 'draw'
      : matchResult.winnerUids.includes(uid)
        ? 'win'
        : 'loss';

    const recordPromise = recordVerifiedMultiplayerMatchForPlayer({
      roomCode: room.roomCode,
      gameId: 'snake',
      roundNumber: matchResult.roundNumber,
      playerUid: uid,
      profile,
      isRegisteredAccount: isSignedInAccount,
      outcome: myOutcome,
      score: matchResult.scores?.[uid] ?? arena?.snakes[uid]?.score ?? 0,
      opponentUids: room.playerOrder.filter((id) => id !== uid),
      completedAt: matchResult.completedAt,
      metrics: {
        snakeLength: arena?.snakes[uid]?.segments.length ?? 0,
      },
    })
      .then((res) => {
        if (res.recorded || res.reason === 'duplicate') {
          recordedSnakeSessionRef.current = matchResult.sessionId;
        }
      })
      .catch(() => {
        // Leave ref unset so a subsequent snapshot can retry safely
      });

    recordingPromiseRef.current = recordPromise;
  }, [room, uid, isSignedInAccount, profile, arena]);

  const roomCode = room?.roomCode ?? null;
  const roomHostUid = room?.hostUid ?? undefined;
  const roomStatus = room?.status ?? null;
  const roomRoundNumber = room?.roundNumber ?? 1;
  const roomStartedAt = room?.startedAt ?? room?.lastActivityAt ?? null;
  const arenaSessionId = arena?.sessionId ?? null;
  const arenaStatus = arena?.status ?? null;

  // HOST ONLY: Authoritative tick loop while arena is active.
  // Non-host clients NEVER run an independent simulation loop.
  useEffect(() => {
    if (!isHost || !roomCode || !arenaSessionId || arenaStatus !== 'in_progress') return;
    const interval = setInterval(() => {
      setArena((prev) => {
        if (!prev || prev.status !== 'in_progress') return prev;
        const next = stepMultiplayerSnakeTick(prev);
        if (next.status === 'completed') {
          playWin();
        }
        if (shouldPublishSnakeSnapshot(lastPublishedArenaRef.current, next)) {
          schedulePublishState(roomCode, next, roomHostUid);
        }
        return next;
      });
    }, MP_SNAKE_TICK_MS);
    return () => clearInterval(interval);
  }, [isHost, roomCode, roomHostUid, arenaSessionId, arenaStatus, playWin, schedulePublishState]);

  // HOST ONLY: Subscribe to per-player steering inputs from `rooms/{roomCode}/snakeInputs`
  // and apply validated direction updates for each participant's own snake.
  useEffect(() => {
    if (!isHost || !roomCode || !arenaSessionId || arenaStatus !== 'in_progress') return;

    const unsubscribe = subscribeToSnakeDirectionInputs(roomCode, {
      onInputs: (inputs) => {
        const freshInputs = inputs.filter((input) => {
          if (input.sessionId !== arenaSessionId) return false;
          if (input.uid === uid) return false;
          const prevSeq = lastAppliedInputSeqRef.current[input.uid] ?? 0;
          return input.seq > prevSeq;
        });
        if (freshInputs.length === 0) return;

        for (const input of freshInputs) {
          lastAppliedInputSeqRef.current[input.uid] = input.seq;
        }

        setArena((prev) => {
          if (!prev || prev.status !== 'in_progress' || prev.sessionId !== arenaSessionId) {
            return prev;
          }
          let updated = prev;
          for (const input of freshInputs) {
            updated = queueMultiplayerSnakeDirection(updated, input.uid, input.direction);
          }
          return updated;
        });
      },
      onError: () => {
        // Transient listener errors must never remove or kick participants
      },
    });

    return () => unsubscribe();
  }, [isHost, roomCode, arenaSessionId, arenaStatus, uid]);

  // NON-HOST ONLY: Subscribe to host-authoritative arena snapshots from
  // `rooms/{roomCode}/snakeState/current` so all participants observe identical
  // snake positions, food, scores, eliminations, and match completion.
  useEffect(() => {
    if (isHost || !roomCode || (roomStatus !== 'in_progress' && roomStatus !== 'completed')) {
      return;
    }
    const roundNumber = Math.max(1, Math.floor(roomRoundNumber));
    const startedAtMs = roomStartedAt ?? Date.now();
    const expectedSessionId = buildSnakeMultiplayerSessionId(
      roomCode,
      roundNumber,
      startedAtMs
    );

    const unsubscribe = subscribeToAuthoritativeSnakeState(roomCode, {
      onState: (incoming) => {
        const currentAuth = authoritativeArenaRef.current;
        if (!shouldAcceptAuthoritativeSnakeState(currentAuth, incoming, expectedSessionId)) {
          return;
        }
        const wasCompleted = currentAuth?.status === 'completed';
        authoritativeArenaRef.current = incoming;
        if (shouldClearPendingLocalInput(localPendingDirRef.current, incoming)) {
          localPendingDirRef.current = null;
          setLocalPendingDirection(null);
        }
        if (incoming.status === 'completed' && !wasCompleted) {
          playWin();
        }
        setArena(incoming);
      },
      onError: () => {
        // Transient listener errors must never kick or disconnect non-host players
      },
    });

    return () => unsubscribe();
  }, [isHost, roomCode, roomStatus, roomRoundNumber, roomStartedAt, playWin]);

  const sendDirection = useCallback(
    (dir: SnakeDirection) => {
      const currentArena = arenaRef.current;
      if (!uid || !roomCode || !currentArena || currentArena.status !== 'in_progress') return;
      if (isHost) {
        setArena((prev) => (prev ? queueMultiplayerSnakeDirection(prev, uid, dir) : prev));
        return;
      }

      const mySnakeNow = currentArena.snakes[uid];
      if (!mySnakeNow || !mySnakeNow.alive) return;

      const nextSeq = ++inputSeqRef.current;
      const pending = localPendingDirRef.current;
      const refDir =
        pending && pending.sessionId === currentArena.sessionId
          ? pending.direction
          : mySnakeNow.direction;
      if (dir !== refDir && !isOppositeDirection(refDir, dir)) {
        localPendingDirRef.current = {
          uid,
          sessionId: currentArena.sessionId,
          direction: dir,
          seq: nextSeq,
        };
        setLocalPendingDirection({ uid, direction: dir });
      }

      void submitSnakeDirectionInput(roomCode, {
        uid,
        sessionId: currentArena.sessionId,
        direction: dir,
        seq: nextSeq,
        updatedAt: Date.now(),
      }).catch(() => {
        // Transient input write failure should not interrupt gameplay
      });
    },
    [uid, roomCode, isHost]
  );

  useEffect(() => {
    if (!arenaSessionId || arenaStatus !== 'in_progress') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'ArrowUp' || e.key === 'w' || e.key === 'W') {
        e.preventDefault();
        sendDirection('up');
      } else if (e.key === 'ArrowDown' || e.key === 's' || e.key === 'S') {
        e.preventDefault();
        sendDirection('down');
      } else if (e.key === 'ArrowLeft' || e.key === 'a' || e.key === 'A') {
        e.preventDefault();
        sendDirection('left');
      } else if (e.key === 'ArrowRight' || e.key === 'd' || e.key === 'D') {
        e.preventDefault();
        sendDirection('right');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [arenaSessionId, arenaStatus, sendDirection]);

  const handleBoardTouchStart = (e: React.TouchEvent) => {
    if (!arena || arena.status !== 'in_progress' || e.touches.length !== 1) {
      touchGestureRef.current = null;
      return;
    }
    const t = e.touches[0];
    if (t) {
      touchGestureRef.current = {
        start: { x: t.clientX, y: t.clientY },
        lastDirection: null,
        handledInMove: false,
      };
    }
  };

  const handleBoardTouchMove = (e: React.TouchEvent) => {
    const gesture = touchGestureRef.current;
    if (!gesture || !arena || arena.status !== 'in_progress' || e.touches.length !== 1) {
      return;
    }
    const t = e.touches[0];
    if (!t) return;
    const current: TouchPoint = { x: t.clientX, y: t.clientY };
    const dir = detectSwipeDirection(gesture.start, current);
    if (!dir) return;

    if (e.cancelable) {
      e.preventDefault();
    }
    gesture.start = current;
    gesture.handledInMove = true;
    if (dir !== gesture.lastDirection) {
      gesture.lastDirection = dir;
      sendDirection(dir);
    }
  };

  const handleBoardTouchEnd = (e: React.TouchEvent) => {
    const gesture = touchGestureRef.current;
    touchGestureRef.current = null;
    if (!gesture || gesture.handledInMove || !arena || arena.status !== 'in_progress') {
      return;
    }
    const end = e.changedTouches[0];
    if (!end) return;
    const dir = detectSwipeDirection(gesture.start, { x: end.clientX, y: end.clientY });
    if (dir && dir !== gesture.lastDirection) {
      sendDirection(dir);
    }
  };

  const handleBoardTouchCancel = () => {
    touchGestureRef.current = null;
  };

  // Waiting room or lobby when not in an active/completed match
  if (!room || room.status === 'waiting') {
    return (
      <div className="space-y-3" data-testid="snake-multiplayer-lobby">
        <div className="max-w-xl mx-auto p-3 rounded-xl bg-[#201A36] border border-[#56E0CB]/40 text-xs text-[#FFF0D7]/80 flex items-start gap-2.5">
          <ShieldCheck className="w-4 h-4 text-[#56E0CB] shrink-0 mt-0.5" />
          <span>
            <strong className="text-[#56E0CB]">Multiplayer Snake (2–10 Players):</strong> Arena edges wrap around to the opposite side! Larger snakes eat smaller snakes on collision. Last snake standing wins.
          </span>
        </div>

        <MultiplayerLobbyAndWaitingRoom
          gameType="snake"
          gameTitle="Neon Snake"
          room={room}
          uid={uid}
          isHost={isHost}
          isLoading={isLoading}
          isReconnecting={isReconnecting}
          isSynchronizing={isSynchronizing}
          isConnected={isConnected}
          error={actionError || error}
          preferredNickname={preferredNickname}
          invitedRoomCode={invitedRoomCode}
          invitationStatus={invitationStatus}
          invitationRoomInfo={invitationRoomInfo}
          onDismissInvitation={dismissInvitation}
          onCreateRoom={(params) =>
            createRoom({ ...params, maxPlayers: 10 as never })
          }
          onJoinRoom={joinRoom}
          onToggleReady={handleToggleReady}
          onStartGame={handleStartGame}
          onLeaveRoom={leaveRoom}
          onCloseRoom={async () => {
            if (room && isHost) {
              await initializeSnakeRealtimeSession({
                roomCode: room.roomCode,
                sessionId: arena?.sessionId ?? `closed_${room.roomCode}`,
                roundNumber: Math.max(1, Math.floor(room.roundNumber ?? 1)),
                hostUid: room.hostUid,
                playerOrder: room.playerOrder,
                status: 'closed',
                createdAt: room.createdAt,
                clearInputs: true,
              }).catch(() => {});
            }
            await closeRoom();
          }}
          onClearError={() => {
            setActionError(null);
            clearError();
          }}
        />
      </div>
    );
  }

  // Transitional state while arena initializes from an in_progress room snapshot
  if (!arena) {
    if (room.status === 'completed') {
      const winnerNames = (room.snakeMatchResult?.winnerUids ?? [])
        .map((w) => room.players[w]?.nickname ?? 'Player');
      return (
        <div
          className="max-w-xl mx-auto space-y-4"
          data-testid="snake-multiplayer-completed-reconnect"
        >
          <div className="p-6 rounded-2xl bg-[#201A36] border-2 border-[#FFC66D]/50 text-center space-y-3">
            <Trophy className="w-8 h-8 text-[#FFC66D] mx-auto" />
            <h2 className="font-['Press_Start_2P'] text-xs sm:text-sm text-[#FFC66D]">
              {room.snakeMatchResult?.isDraw
                ? 'DRAW MATCH!'
                : winnerNames.length > 0
                  ? `${winnerNames.join(' & ').toUpperCase()} WINS!`
                  : 'MATCH COMPLETED!'}
            </h2>
            <p className="text-xs text-[#FFF0D7]/75">
              Room <strong className="text-[#56E0CB]">{room.roomCode}</strong> is ready for the next round.
            </p>
            {isHost ? (
              <button
                type="button"
                onClick={() => void handleReturnToWaiting()}
                disabled={isReturningToWaiting}
                data-testid="snake-mp-return-waiting-btn"
                className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-[#56E0CB] text-[#171329] font-['Press_Start_2P'] text-[10px] uppercase cursor-pointer disabled:opacity-50"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Return to Waiting Room</span>
              </button>
            ) : (
              <p
                className="text-xs text-[#FFC66D] inline-flex items-center justify-center gap-2"
                data-testid="snake-mp-waiting-for-host"
              >
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>Waiting for the host to return everyone to the waiting room...</span>
              </p>
            )}
          </div>
          <RoomSocialBar room={room} uid={uid} isHost={isHost} compact={true} />
        </div>
      );
    }

    return (
      <div
        className="max-w-xl mx-auto p-6 sm:p-8 rounded-2xl bg-[#292342]/90 border-2 border-[#56E0CB]/40 text-center space-y-3"
        data-testid="snake-multiplayer-starting"
      >
        <Loader2 className="w-8 h-8 text-[#56E0CB] animate-spin mx-auto" />
        <p className="font-['Press_Start_2P'] text-xs text-[#56E0CB] uppercase tracking-wider">
          Starting Multiplayer Snake...
        </p>
        <p className="text-xs text-[#FFF0D7]/75">
          Syncing arena for Room <strong>{room.roomCode}</strong>...
        </p>
      </div>
    );
  }

  const mySnake = uid ? arena.snakes[uid] : null;
  const rankedSnakes = [...arena.playerOrder]
    .map((u) => arena.snakes[u])
    .sort((a, b) => (a.placement ?? 99) - (b.placement ?? 99) || b.score - a.score);

  return (
    <div className="max-w-4xl mx-auto space-y-4" data-testid="snake-multiplayer-active">
      {actionError && (
        <div
          role="alert"
          className="p-3 rounded-xl bg-[#FF776E]/15 border border-[#FF776E] text-xs text-[#FFF0D7] flex items-center gap-2"
        >
          <AlertTriangle className="w-4 h-4 text-[#FF776E] shrink-0" />
          <span>{actionError}</span>
        </div>
      )}

      {/* Live 2–10 Player Scoreboard */}
      <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-5 gap-2">
        {rankedSnakes.map((s) => (
          <div
            key={s.uid}
            className={`p-2.5 rounded-xl bg-[#201A36] border text-xs ${
              s.alive ? 'border-[#3D345F]' : 'border-[#FF776E]/40 opacity-65'
            }`}
          >
            <div className="flex items-center justify-between gap-1">
              <span className="inline-flex items-center gap-1.5 font-bold text-[#FFF0D7] min-w-0">
                <span
                  className="w-2.5 h-2.5 rounded-full shrink-0"
                  style={{ backgroundColor: s.color }}
                />
                <span className="truncate">{s.username}</span>
                <ArcadeLevelBadge
                  level={levelBadges[s.uid]?.level}
                  title={levelBadges[s.uid]?.title}
                  size="xs"
                />
              </span>
              {!s.alive && <Skull className="w-3.5 h-3.5 text-[#FF776E] shrink-0" />}
            </div>
            <div className="flex items-center justify-between text-[11px] mt-1 font-mono">
              <span style={{ color: s.color }}>{s.score} pts</span>
              <span className="text-[#FFF0D7]/65">Len {s.segments.length}</span>
            </div>
          </div>
        ))}
      </div>

      {/* Elimination Feedback for Current Player */}
      {mySnake && !mySnake.alive && arena.status === 'in_progress' && (
        <div
          role="status"
          className="p-3 rounded-xl bg-[#FF776E]/15 border border-[#FF776E] text-xs text-[#FFF0D7] text-center"
        >
          <strong className="text-[#FF776E]">You were eliminated!</strong>{' '}
          {mySnake.eliminationReason} — Final Score: {mySnake.score} pts (Rank #{mySnake.placement})
        </div>
      )}

      {/* Shared 26x26 Multiplayer Arena (60 FPS Interpolated Canvas + Touch Swipe) */}
      <div
        onTouchStart={handleBoardTouchStart}
        onTouchMove={handleBoardTouchMove}
        onTouchEnd={handleBoardTouchEnd}
        onTouchCancel={handleBoardTouchCancel}
        data-testid="snake-mp-grid"
        className="relative aspect-square w-full max-w-[520px] mx-auto rounded-2xl bg-[#120E24] border-2 border-[#56E0CB]/70 p-1.5 touch-none overscroll-none select-none overflow-hidden"
      >
        <SnakeArenaCanvas
          arena={arena}
          tickDurationMs={MP_SNAKE_TICK_MS}
          localPendingDirection={!isHost ? localPendingDirection : null}
        />

        {/* Completed Results Overlay -> Universal Return to Waiting Room */}
        {arena.status === 'completed' && (
          <div
            className="absolute inset-0 bg-[#171329]/92 p-5 flex flex-col items-center justify-center text-center space-y-3"
            data-testid="snake-mp-results-overlay"
          >
            <Trophy className="w-8 h-8 text-[#FFC66D]" />
            <h2 className="font-['Press_Start_2P'] text-xs sm:text-sm text-[#FFC66D]">
              {arena.isDraw
                ? 'DRAW MATCH!'
                : `${arena.winnerUids
                    .map((w) => arena.snakes[w]?.username ?? 'Player')
                    .join(' & ')
                    .toUpperCase()} WINS!`}
            </h2>

            <div className="w-full max-w-xs space-y-1.5 text-xs">
              {rankedSnakes.slice(0, 5).map((s) => (
                <div
                  key={s.uid}
                  className="flex items-center justify-between px-3 py-1.5 rounded-lg bg-[#201A36] border border-[#3D345F]"
                >
                  <span className="inline-flex items-center gap-1.5 font-bold text-[#FFF0D7] min-w-0">
                    {s.placement === 1 && <Crown className="w-3.5 h-3.5 text-[#FFC66D] shrink-0" />}
                    <span className="shrink-0">#{s.placement ?? '-'}</span>
                    <span className="truncate">{s.username}</span>
                    <ArcadeLevelBadge
                      level={levelBadges[s.uid]?.level}
                      title={levelBadges[s.uid]?.title}
                      size="xs"
                    />
                  </span>
                  <span className="font-mono text-[#56E0CB]">
                    {s.score} pts · Len {s.segments.length}
                  </span>
                </div>
              ))}
            </div>

            {isHost ? (
              <button
                type="button"
                onClick={() => void handleReturnToWaiting()}
                disabled={isReturningToWaiting}
                data-testid="snake-mp-return-waiting-btn"
                className="inline-flex items-center gap-2 px-5 py-2.5 rounded-xl bg-[#56E0CB] text-[#171329] font-['Press_Start_2P'] text-[10px] uppercase cursor-pointer disabled:opacity-50"
              >
                <RotateCcw className="w-3.5 h-3.5" />
                <span>Return to Waiting Room</span>
              </button>
            ) : (
              <p
                className="text-xs text-[#FFC66D] inline-flex items-center justify-center gap-2"
                data-testid="snake-mp-waiting-for-host"
              >
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                <span>Waiting for the host to return everyone to the waiting room...</span>
              </p>
            )}
          </div>
        )}
      </div>

      {/* Subtle Mobile Swipe Hint & Active Transport Diagnostic */}
      <div className="flex flex-wrap items-center justify-center gap-2 text-[11px] text-[#FFF0D7]/55">
        <span className="sm:hidden" data-testid="snake-mp-swipe-hint">
          Swipe directly on the arena to steer
        </span>
        <span
          data-testid="snake-sync-transport-badge"
          className={`px-2 py-0.5 rounded-full border text-[10px] font-mono ${
            getActiveSnakeSyncTransport() === 'rtdb'
              ? 'bg-[#56E0CB]/12 border-[#56E0CB]/40 text-[#56E0CB]'
              : 'bg-[#FFC66D]/10 border-[#FFC66D]/35 text-[#FFC66D]/85'
          }`}
        >
          Sync:{' '}
          {getActiveSnakeSyncTransport() === 'rtdb'
            ? 'RTDB WebSocket'
            : getActiveSnakeSyncTransport() === 'firestore'
              ? 'Firestore Fallback'
              : 'Local Test'}
        </span>
      </div>

      <RoomSocialBar room={room} uid={uid} isHost={isHost} compact={true} anchorMode="board" />
    </div>
  );
};

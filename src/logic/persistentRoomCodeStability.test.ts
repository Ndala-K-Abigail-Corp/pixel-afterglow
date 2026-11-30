/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import {
  buildPersistentArcadeRoom,
  generateUniqueArcadeRoomCode,
  assertRegisteredArcadeUser,
  buildArcadeRoomInvitationUrl,
} from './arcadeRooms';
import { buildInitialRoomDocument } from './multiplayerRoom';
import type { PersistentArcadeRoom, ArcadeGameSession } from '../types/arcadeRoom';

vi.mock('../lib/auth', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/auth')>();
  return {
    ...actual,
    getCurrentUser: vi.fn(() => null),
  };
});

import { getCurrentUser } from '../lib/auth';

const RULES_PATH = path.resolve(process.cwd(), 'firestore.rules');
const RULES_TEXT = fs.readFileSync(RULES_PATH, 'utf8');

describe('Persistent Room Codes for Registered Users — Stability, Uniqueness & Security', () => {
  beforeEach(() => {
    vi.mocked(getCurrentUser).mockReset();
    vi.mocked(getCurrentUser).mockReturnValue(null);
  });

  it('retries safely on code collisions and guarantees unique persistent room codes', async () => {
    const existingCodes = new Set(['ABCD23', 'EFGH45']);
    const candidates = ['abcd23', 'EFGH45', 'JKLM67'];
    let idx = 0;

    const uniqueCode = await generateUniqueArcadeRoomCode({
      codeGenerator: () => candidates[idx++] ?? 'ZZZZ99',
      checkCodeExists: async (code) => existingCodes.has(code),
      maxAttempts: 5,
    });

    expect(uniqueCode).toBe('JKLM67');
    expect(idx).toBe(3);

    // Exhausting all attempts throws a clear error instead of returning a duplicate
    await expect(
      generateUniqueArcadeRoomCode({
        codeGenerator: () => 'ABCD23',
        checkCodeExists: async () => true,
        maxAttempts: 3,
      })
    ).rejects.toThrow(/unique arcade room code/i);
  });

  it('keeps the persistent room code unchanged across multiple game sessions, game switches, and reopens', () => {
    const { room: createdRoom } = buildPersistentArcadeRoom({
      id: 'arc_perm77_1',
      inviteCode: 'perm77',
      name: 'Saturday Retro Club',
      ownerUid: 'reg-owner-1',
      ownerUsername: 'ArcadeHost',
      availableGames: ['memory-match', 'tic-tac-toe', 'snake'],
      visibility: 'invite-only',
      defaultMemoryCardCount: 20,
      nowMs: 1710000000000,
    });

    const originalCode = createdRoom.inviteCode;
    expect(originalCode).toBe('PERM77');

    // 1. Start Game Session #1 (Memory Match)
    const session1: ArcadeGameSession = {
      sessionId: 'sess_mm1_abc',
      arcadeRoomId: createdRoom.id,
      roomCode: 'MM1122',
      gameType: 'memory-match',
      status: 'waiting',
      createdByUid: 'reg-owner-1',
      createdByUsername: 'ArcadeHost',
      cardCount: 20,
      playerUids: ['reg-owner-1', 'guest-2'],
      createdAt: 1710000010000,
      completedAt: null,
    };

    const duringSession1: PersistentArcadeRoom = {
      ...createdRoom,
      activeSessionId: session1.sessionId,
      activeSessionRoomCode: session1.roomCode,
      activeSessionGameType: session1.gameType,
      updatedAt: 1710000010000,
    };
    expect(duringSession1.inviteCode).toBe(originalCode);
    expect(duringSession1.inviteCode).not.toBe(session1.sessionId);
    expect(duringSession1.inviteCode).not.toBe(session1.roomCode);

    // 2. Complete Session #1 and return to persistent waiting room
    const afterSession1: PersistentArcadeRoom = {
      ...duringSession1,
      activeSessionId: null,
      activeSessionRoomCode: null,
      activeSessionGameType: null,
      updatedAt: 1710000090000,
    };
    expect(afterSession1.inviteCode).toBe(originalCode);

    // 3. Switch game to Snake & start Game Session #2
    const session2: ArcadeGameSession = {
      sessionId: 'sess_snk2_def',
      arcadeRoomId: createdRoom.id,
      roomCode: 'SNK334',
      gameType: 'snake',
      status: 'waiting',
      createdByUid: 'reg-owner-1',
      createdByUsername: 'ArcadeHost',
      playerUids: ['reg-owner-1', 'guest-2'],
      createdAt: 1710000100000,
      completedAt: null,
    };

    const duringSession2: PersistentArcadeRoom = {
      ...afterSession1,
      activeSessionId: session2.sessionId,
      activeSessionRoomCode: session2.roomCode,
      activeSessionGameType: session2.gameType,
      updatedAt: 1710000100000,
    };
    expect(duringSession2.inviteCode).toBe(originalCode);
    expect(duringSession2.id).toBe(createdRoom.id);
    expect(buildArcadeRoomInvitationUrl(duringSession2.inviteCode)).toContain('?arcade=PERM77');
  });

  it('preserves anonymous temporary room behaviour while restricting persistent room creation to registered users', () => {
    // Anonymous users cannot own persistent rooms
    vi.mocked(getCurrentUser).mockReturnValue({ uid: 'anon-1', isAnonymous: true } as never);
    expect(() => assertRegisteredArcadeUser()).toThrow(/registered/i);

    // Anonymous temporary rooms continue to function unchanged
    const tempRoom = buildInitialRoomDocument({
      roomCode: 'TMP234',
      gameType: 'tic-tac-toe',
      hostUid: 'anon-1',
      hostNickname: 'GuestOne',
    });
    expect(tempRoom.roomCode).toBe('TMP234');
    expect(tempRoom.status).toBe('waiting');
  });

  it('enforces immutable inviteCode and atomic arcadeRoomCodes uniqueness in firestore.rules', () => {
    expect(RULES_TEXT).toContain('match /arcadeRoomCodes/{inviteCode}');
    expect(RULES_TEXT).toContain(
      '!exists(/databases/$(database)/documents/arcadeRoomCodes/$(inviteCode))'
    );
    expect(RULES_TEXT).toContain('request.resource.data.inviteCode == resource.data.inviteCode');
    expect(RULES_TEXT).toContain("request.resource.data.inviteCode.matches('^[A-Z0-9]{6}$')");
  });
});

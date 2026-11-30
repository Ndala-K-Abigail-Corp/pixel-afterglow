/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Executable Firebase Realtime Database Security Rules Test Suite.
 *
 * Parses `database.rules.json` directly and evaluates its actual `.read`, `.write`,
 * and `.validate` expressions using Firebase RTDB rule semantics:
 * - Cascading OR semantics for `.read` and `.write` along the path from root to target.
 * - Cascading AND semantics for `.validate` along the path and recursively across children
 *   (including `$other: { ".validate": false }`) on all non-null writes.
 * - Faithful `RuleDataSnapshot` API (`val()`, `exists()`, `child()`, `hasChildren()`,
 *   `isString()`, `isNumber()`, `isBoolean()`).
 */

import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect } from 'vitest';

const RULES_JSON = JSON.parse(
  fs.readFileSync(path.resolve(process.cwd(), 'database.rules.json'), 'utf8')
) as { rules: RuleNode };

interface RuleNode {
  '.read'?: string | boolean;
  '.write'?: string | boolean;
  '.validate'?: string | boolean;
  [key: string]: RuleNode | string | boolean | undefined;
}

class RuleDataSnapshot {
  private readonly value: unknown;

  constructor(value: unknown) {
    this.value = value;
  }

  val(): unknown {
    return this.value === undefined ? null : this.value;
  }

  exists(): boolean {
    return this.value !== null && this.value !== undefined;
  }

  isString(): boolean {
    return typeof this.value === 'string';
  }

  isNumber(): boolean {
    return typeof this.value === 'number' && Number.isFinite(this.value);
  }

  isBoolean(): boolean {
    return typeof this.value === 'boolean';
  }

  child(childPath: string): RuleDataSnapshot {
    const segments = childPath.split('/').filter(Boolean);
    let cursor: unknown = this.value;
    for (const seg of segments) {
      if (cursor && typeof cursor === 'object' && seg in (cursor as Record<string, unknown>)) {
        cursor = (cursor as Record<string, unknown>)[seg];
      } else {
        return new RuleDataSnapshot(null);
      }
    }
    return new RuleDataSnapshot(cursor);
  }

  hasChildren(keys: string[]): boolean {
    if (!this.value || typeof this.value !== 'object') return false;
    const obj = this.value as Record<string, unknown>;
    return keys.every((k) => k in obj && obj[k] !== null && obj[k] !== undefined);
  }
}

function cloneDb<T>(obj: T): T {
  return JSON.parse(JSON.stringify(obj)) as T;
}

function getAtPath(root: Record<string, unknown>, segments: string[]): unknown {
  let cursor: unknown = root;
  for (const seg of segments) {
    if (cursor && typeof cursor === 'object' && seg in (cursor as Record<string, unknown>)) {
      cursor = (cursor as Record<string, unknown>)[seg];
    } else {
      return null;
    }
  }
  return cursor;
}

function setAtPath(
  root: Record<string, unknown>,
  segments: string[],
  nextVal: unknown
): Record<string, unknown> {
  const copy = cloneDb(root);
  if (segments.length === 0) {
    return (nextVal ?? {}) as Record<string, unknown>;
  }
  let cursor: Record<string, unknown> = copy;
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    if (!cursor[seg] || typeof cursor[seg] !== 'object') {
      cursor[seg] = {};
    }
    cursor = cursor[seg] as Record<string, unknown>;
  }
  const leaf = segments[segments.length - 1];
  if (nextVal === null || nextVal === undefined) {
    delete cursor[leaf];
  } else {
    cursor[leaf] = cloneDb(nextVal);
  }
  return copy;
}

function evalExpr(
  expr: string | boolean | undefined,
  ctx: {
    auth: { uid: string } | null;
    root: RuleDataSnapshot;
    data: RuleDataSnapshot;
    newData: RuleDataSnapshot;
    wildcards: Record<string, string>;
  }
): boolean {
  if (expr === undefined) return false;
  if (typeof expr === 'boolean') return expr;

  // Firebase RTDB String.prototype.matches(regex) -> JS RegExp.test(str)
  const patchedExpr = expr.replace(
    /(\$[A-Za-z0-9_]+)\.matches\((\/[^/]+\/[a-z]*)\)/g,
    '($2).test($1)'
  );

  const argNames = ['auth', 'root', 'data', 'newData', ...Object.keys(ctx.wildcards)];
  const argVals = [
    ctx.auth,
    ctx.root,
    ctx.data,
    ctx.newData,
    ...Object.values(ctx.wildcards),
  ];

  const fn = new Function(...argNames, `return Boolean(${patchedExpr});`);
  return Boolean(fn(...argVals));
}

interface MatchedStep {
  node: RuleNode;
  pathSegments: string[];
  wildcards: Record<string, string>;
}

function resolveRuleSteps(segments: string[]): MatchedStep[] {
  const steps: MatchedStep[] = [];
  let node: RuleNode | undefined = RULES_JSON.rules;
  const wildcards: Record<string, string> = {};
  steps.push({ node, pathSegments: [], wildcards: { ...wildcards } });

  for (let i = 0; i < segments.length; i++) {
    if (!node) break;
    const seg = segments[i];
    const namedChild = node[seg];
    if (namedChild && typeof namedChild === 'object') {
      node = namedChild;
    } else {
      const wildcardKey = Object.keys(node).find((k) => k.startsWith('$'));
      if (!wildcardKey) {
        break;
      }
      wildcards[wildcardKey] = seg;
      node = node[wildcardKey] as RuleNode;
    }
    steps.push({
      node,
      pathSegments: segments.slice(0, i + 1),
      wildcards: { ...wildcards },
    });
  }
  return steps;
}

function canRead(
  db: Record<string, unknown>,
  targetPath: string,
  auth: { uid: string } | null
): boolean {
  const segments = targetPath.split('/').filter(Boolean);
  const steps = resolveRuleSteps(segments);
  const rootSnap = new RuleDataSnapshot(db);

  // Firebase RTDB `.read` cascades with OR from root to target
  for (const step of steps) {
    if (step.node['.read'] === undefined) continue;
    const dataSnap = new RuleDataSnapshot(getAtPath(db, step.pathSegments));
    if (
      evalExpr(step.node['.read'], {
        auth,
        root: rootSnap,
        data: dataSnap,
        newData: dataSnap,
        wildcards: step.wildcards,
      })
    ) {
      return true;
    }
  }
  return false;
}

function validateSubtree(
  node: RuleNode,
  oldDb: Record<string, unknown>,
  newDb: Record<string, unknown>,
  pathSegments: string[],
  wildcards: Record<string, string>,
  auth: { uid: string } | null
): boolean {
  const newVal = getAtPath(newDb, pathSegments);
  // RTDB skips `.validate` for deletions (null/undefined)
  if (newVal === null || newVal === undefined) return true;

  if (node['.validate'] !== undefined) {
    const ok = evalExpr(node['.validate'], {
      auth,
      root: new RuleDataSnapshot(oldDb),
      data: new RuleDataSnapshot(getAtPath(oldDb, pathSegments)),
      newData: new RuleDataSnapshot(newVal),
      wildcards,
    });
    if (!ok) return false;
  }

  if (newVal && typeof newVal === 'object' && !Array.isArray(newVal)) {
    for (const key of Object.keys(newVal as Record<string, unknown>)) {
      const named = node[key];
      if (named && typeof named === 'object') {
        if (!validateSubtree(named, oldDb, newDb, [...pathSegments, key], wildcards, auth)) {
          return false;
        }
      } else {
        const wildcardKey = Object.keys(node).find((k) => k.startsWith('$'));
        if (wildcardKey) {
          const childNode = node[wildcardKey] as RuleNode;
          const nextWildcards = { ...wildcards, [wildcardKey]: key };
          if (
            !validateSubtree(
              childNode,
              oldDb,
              newDb,
              [...pathSegments, key],
              nextWildcards,
              auth
            )
          ) {
            return false;
          }
        }
      }
    }
  }

  return true;
}

function canWrite(
  db: Record<string, unknown>,
  targetPath: string,
  nextVal: unknown,
  auth: { uid: string } | null
): boolean {
  const segments = targetPath.split('/').filter(Boolean);
  const steps = resolveRuleSteps(segments);
  const oldRootSnap = new RuleDataSnapshot(db);
  const newDb = setAtPath(db, segments, nextVal);

  // 1. `.write` cascades with OR from root to target
  let writeAllowed = false;
  for (const step of steps) {
    if (step.node['.write'] === undefined) continue;
    const ok = evalExpr(step.node['.write'], {
      auth,
      root: oldRootSnap,
      data: new RuleDataSnapshot(getAtPath(db, step.pathSegments)),
      newData: new RuleDataSnapshot(getAtPath(newDb, step.pathSegments)),
      wildcards: step.wildcards,
    });
    if (ok) {
      writeAllowed = true;
      break;
    }
  }
  if (!writeAllowed) return false;

  // 2. `.validate` cascades with AND on all ancestor steps and across the written subtree
  if (nextVal !== null && nextVal !== undefined) {
    for (const step of steps) {
      if (step.node['.validate'] === undefined) continue;
      const ok = evalExpr(step.node['.validate'], {
        auth,
        root: oldRootSnap,
        data: new RuleDataSnapshot(getAtPath(db, step.pathSegments)),
        newData: new RuleDataSnapshot(getAtPath(newDb, step.pathSegments)),
        wildcards: step.wildcards,
      });
      if (!ok) return false;
    }
    const leafStep = steps[steps.length - 1];
    if (leafStep && !validateSubtree(leafStep.node, db, newDb, segments, leafStep.wildcards, auth)) {
      return false;
    }
  }

  return true;
}

function buildActiveSessionDb(): Record<string, unknown> {
  return {
    snakeSessions: {
      ROOM88: {
        meta: {
          roomCode: 'ROOM88',
          sessionId: 'snake_ROOM88_r1_1710000001000',
          roundNumber: 1,
          hostUid: 'host-1',
          participants: {
            'host-1': true,
            'guest-2': true,
          },
          status: 'in_progress',
          createdAt: 1710000000000,
          updatedAt: 1710000001000,
        },
        state: {
          sessionId: 'snake_ROOM88_r1_1710000001000',
          hostUid: 'host-1',
          roundNumber: 1,
          tick: 10,
          status: 'in_progress',
          playerOrder: ['host-1', 'guest-2'],
          snakes: {
            'host-1': { score: 20, alive: true },
            'guest-2': { score: 10, alive: true },
          },
          isDraw: false,
          updatedAt: 1710000005000,
        },
        inputs: {
          'guest-2': {
            uid: 'guest-2',
            sessionId: 'snake_ROOM88_r1_1710000001000',
            direction: 'up',
            seq: 3,
            updatedAt: 1710000004000,
          },
        },
      },
    },
  };
}

describe('RTDB Security Rules — Adversarial Permission & Lifecycle Evaluation', () => {
  it('1. Blocks non-members and unauthenticated users from reading a session', () => {
    const db = buildActiveSessionDb();
    expect(canRead(db, 'snakeSessions/ROOM88/state', null)).toBe(false);
    expect(canRead(db, 'snakeSessions/ROOM88/state', { uid: 'outsider-99' })).toBe(false);
    expect(canRead(db, 'snakeSessions/ROOM88/meta', { uid: 'outsider-99' })).toBe(false);
    expect(canRead(db, 'snakeSessions/ROOM88/inputs', { uid: 'outsider-99' })).toBe(false);
    // Authorized host and guest CAN read
    expect(canRead(db, 'snakeSessions/ROOM88/state', { uid: 'host-1' })).toBe(true);
    expect(canRead(db, 'snakeSessions/ROOM88/state', { uid: 'guest-2' })).toBe(true);
  });

  it('2. Blocks non-host players from writing authoritative state', () => {
    const db = buildActiveSessionDb();
    const nextState = {
      sessionId: 'snake_ROOM88_r1_1710000001000',
      hostUid: 'host-1',
      roundNumber: 1,
      tick: 11,
      status: 'in_progress',
      playerOrder: ['host-1', 'guest-2'],
      snakes: { 'host-1': { score: 20 }, 'guest-2': { score: 999 } },
      isDraw: false,
      updatedAt: 1710000006000,
    };
    expect(canWrite(db, 'snakeSessions/ROOM88/state', nextState, { uid: 'guest-2' })).toBe(false);
    expect(canWrite(db, 'snakeSessions/ROOM88/state', { ...nextState, hostUid: 'guest-2' }, { uid: 'guest-2' })).toBe(false);
    expect(canWrite(db, 'snakeSessions/ROOM88/state', nextState, { uid: 'outsider-99' })).toBe(false);
    // Host CAN publish next authoritative tick
    expect(canWrite(db, 'snakeSessions/ROOM88/state', nextState, { uid: 'host-1' })).toBe(true);
  });

  it('3. Blocks submitting inputs for another UID or injecting extra fields', () => {
    const db = buildActiveSessionDb();
    const validGuestInput = {
      uid: 'guest-2',
      sessionId: 'snake_ROOM88_r1_1710000001000',
      direction: 'left',
      seq: 4,
      updatedAt: 1710000006000,
    };
    // Guest cannot write under host-1's input node
    expect(
      canWrite(db, 'snakeSessions/ROOM88/inputs/host-1', { ...validGuestInput, uid: 'host-1' }, { uid: 'guest-2' })
    ).toBe(false);
    // Host cannot forge guest-2's input
    expect(canWrite(db, 'snakeSessions/ROOM88/inputs/guest-2', validGuestInput, { uid: 'host-1' })).toBe(false);
    // Outsider cannot write their own input into a room they are not in
    expect(
      canWrite(db, 'snakeSessions/ROOM88/inputs/outsider-99', { ...validGuestInput, uid: 'outsider-99' }, { uid: 'outsider-99' })
    ).toBe(false);
    // Guest cannot inject forged score/winner fields into their input doc ($other: false)
    expect(
      canWrite(db, 'snakeSessions/ROOM88/inputs/guest-2', { ...validGuestInput, score: 9999 }, { uid: 'guest-2' })
    ).toBe(false);
    // Guest CAN submit their own valid input
    expect(canWrite(db, 'snakeSessions/ROOM88/inputs/guest-2', validGuestInput, { uid: 'guest-2' })).toBe(true);
  });

  it('4. Blocks former players from sending inputs after session completes, returns to waiting, or closes', () => {
    for (const status of ['completed', 'waiting', 'closed'] as const) {
      const db = buildActiveSessionDb();
      ((db.snakeSessions as Record<string, unknown>).ROOM88 as Record<string, Record<string, unknown>>).meta.status = status;
      expect(
        canWrite(
          db,
          'snakeSessions/ROOM88/inputs/guest-2',
          {
            uid: 'guest-2',
            sessionId: 'snake_ROOM88_r1_1710000001000',
            direction: 'down',
            seq: 5,
            updatedAt: 1710000007000,
          },
          { uid: 'guest-2' }
        )
      ).toBe(false);
    }
  });

  it('5. Blocks non-host winner/score forgery and blocks mutating an already-completed state', () => {
    const db = buildActiveSessionDb();
    const completedState = {
      sessionId: 'snake_ROOM88_r1_1710000001000',
      hostUid: 'host-1',
      roundNumber: 1,
      tick: 15,
      status: 'completed',
      playerOrder: ['host-1', 'guest-2'],
      snakes: { 'host-1': { score: 40 }, 'guest-2': { score: 10 } },
      winnerUids: ['host-1'],
      isDraw: false,
      updatedAt: 1710000010000,
    };
    // Guest cannot forge winner
    expect(canWrite(db, 'snakeSessions/ROOM88/state', completedState, { uid: 'guest-2' })).toBe(false);
    // Host commits completion once
    expect(canWrite(db, 'snakeSessions/ROOM88/state', completedState, { uid: 'host-1' })).toBe(true);
    // Once state is completed for this sessionId, even host cannot rewrite/alter winner or scores
    ((db.snakeSessions as Record<string, unknown>).ROOM88 as Record<string, unknown>).state = completedState;
    expect(
      canWrite(
        db,
        'snakeSessions/ROOM88/state',
        { ...completedState, tick: 16, winnerUids: ['guest-2'] },
        { uid: 'host-1' }
      )
    ).toBe(false);
  });

  it('6. Blocks malformed metadata, invalid participant keys, non-boolean participant values, and unknown fields', () => {
    const emptyDb = { snakeSessions: {} };
    const baseMeta = {
      roomCode: 'ROOM99',
      sessionId: 'snake_ROOM99_r1_1710000001000',
      roundNumber: 1,
      hostUid: 'host-1',
      participants: { 'host-1': true, 'guest-2': true },
      status: 'waiting',
      createdAt: 1710000000000,
      updatedAt: 1710000001000,
    };

    // Valid creation passes
    expect(canWrite(emptyDb, 'snakeSessions/ROOM99/meta', baseMeta, { uid: 'host-1' })).toBe(true);

    // Malformed roomCode fails
    expect(
      canWrite(emptyDb, 'snakeSessions/bad_code/meta', { ...baseMeta, roomCode: 'bad_code' }, { uid: 'host-1' })
    ).toBe(false);

    // Malformed participant value (string/false instead of literal true) fails
    expect(
      canWrite(
        emptyDb,
        'snakeSessions/ROOM99/meta',
        { ...baseMeta, participants: { 'host-1': true, 'guest-2': false } },
        { uid: 'host-1' }
      )
    ).toBe(false);

    // Malformed participant UID (spaces/wildcards) fails
    expect(
      canWrite(
        emptyDb,
        'snakeSessions/ROOM99/meta',
        { ...baseMeta, participants: { 'host-1': true, 'bad uid *': true } },
        { uid: 'host-1' }
      )
    ).toBe(false);

    // Unknown extra field on meta fails ($other: false)
    expect(
      canWrite(emptyDb, 'snakeSessions/ROOM99/meta', { ...baseMeta, publicRead: true }, { uid: 'host-1' })
    ).toBe(false);

    // Unknown sibling subtree under snakeSessions/$roomCode fails ($other: false)
    expect(canWrite(emptyDb, 'snakeSessions/ROOM99/hacked', { ok: true }, { uid: 'host-1' })).toBe(false);
  });

  it('7. Permanently locks closed sessions so neither outsiders nor the former host can reopen them', () => {
    const db = buildActiveSessionDb();
    const roomNode = (db.snakeSessions as Record<string, unknown>).ROOM88 as Record<string, Record<string, unknown>>;
    roomNode.meta.status = 'closed';

    const reopenAttempt = {
      ...roomNode.meta,
      status: 'in_progress',
      updatedAt: 1710000099000,
    };

    // Outsider cannot hijack/reopen closed session
    expect(
      canWrite(
        db,
        'snakeSessions/ROOM88/meta',
        { ...reopenAttempt, hostUid: 'outsider-99', participants: { 'outsider-99': true } },
        { uid: 'outsider-99' }
      )
    ).toBe(false);

    // Even original host cannot reopen a closed session
    expect(canWrite(db, 'snakeSessions/ROOM88/meta', reopenAttempt, { uid: 'host-1' })).toBe(false);

    // Host cannot write state into a closed session
    expect(
      canWrite(
        db,
        'snakeSessions/ROOM88/state',
        { ...roomNode.state, tick: 11 },
        { uid: 'host-1' }
      )
    ).toBe(false);
  });

  it('8. Blocks stale inputs, seq replays, round regressions, and old sessionId state across round transitions', () => {
    const db = buildActiveSessionDb();
    const roomNode = (db.snakeSessions as Record<string, unknown>).ROOM88 as Record<string, Record<string, unknown>>;

    // Replay or older seq for same session is blocked
    expect(
      canWrite(
        db,
        'snakeSessions/ROOM88/inputs/guest-2',
        {
          uid: 'guest-2',
          sessionId: 'snake_ROOM88_r1_1710000001000',
          direction: 'down',
          seq: 3, // already at seq 3
          updatedAt: 1710000008000,
        },
        { uid: 'guest-2' }
      )
    ).toBe(false);

    // Transition to Round 2
    const round2Meta = {
      ...roomNode.meta,
      sessionId: 'snake_ROOM88_r2_1710000050000',
      roundNumber: 2,
      status: 'in_progress',
      updatedAt: 1710000050000,
    };
    expect(canWrite(db, 'snakeSessions/ROOM88/meta', round2Meta, { uid: 'host-1' })).toBe(true);
    roomNode.meta = round2Meta;

    // Round regression back to Round 1 is blocked
    expect(
      canWrite(db, 'snakeSessions/ROOM88/meta', { ...round2Meta, roundNumber: 1 }, { uid: 'host-1' })
    ).toBe(false);

    // Stale Round 1 input arriving during Round 2 is blocked (sessionId mismatch)
    expect(
      canWrite(
        db,
        'snakeSessions/ROOM88/inputs/guest-2',
        {
          uid: 'guest-2',
          sessionId: 'snake_ROOM88_r1_1710000001000',
          direction: 'right',
          seq: 99,
          updatedAt: 1710000051000,
        },
        { uid: 'guest-2' }
      )
    ).toBe(false);

    // Stale Round 1 state arriving during Round 2 is blocked (sessionId & roundNumber mismatch)
    expect(
      canWrite(
        db,
        'snakeSessions/ROOM88/state',
        {
          ...roomNode.state,
          tick: 20,
          sessionId: 'snake_ROOM88_r1_1710000001000',
          roundNumber: 1,
        },
        { uid: 'host-1' }
      )
    ).toBe(false);

    // Fresh Round 2 tick 0 state succeeds cleanly
    expect(
      canWrite(
        db,
        'snakeSessions/ROOM88/state',
        {
          ...roomNode.state,
          sessionId: 'snake_ROOM88_r2_1710000050000',
          roundNumber: 2,
          tick: 0,
          status: 'in_progress',
        },
        { uid: 'host-1' }
      )
    ).toBe(true);
  });
});

# Pixel Afterglow — Multiplayer Architecture Standard

**Reference Implementation:** Memory Match Multiplayer (`MemoryMatchMultiplayerView.tsx`, `multiplayerRoom.ts`, `useMultiplayerRoom.ts`, `MultiplayerLobbyAndWaitingRoom.tsx`, `matchRecording.ts`).

All multiplayer games in Pixel Afterglow (Memory Match, Tic-Tac-Toe, Neon Snake, and all future games) MUST follow this shared session & round architecture while implementing their own game-specific mechanics.

---

## 1. Session vs. Round Data Separation

### Session (`rooms/{roomCode}`)
Represents the reusable multiplayer gathering across multiple rounds:
- **Stable Identity**: `roomCode` (6-char immutable shareable code), `gameType`, `hostUid`, `createdAt`.
- **Membership**: `players` map keyed by Firebase Auth UID + ordered `playerOrder` array (respecting `GAME_PLAYER_LIMITS`).
- **Lifecycle Status**: `waiting` → `in_progress` → `completed` → `waiting` (next round, same code) → `closed` / `expired`.
- **Monotonic Round Counter**: `roundNumber` increments on every `returnRoomToWaiting` (`completed` round `N` → `waiting` round `N + 1`). `getRoomRoundNumber()` and `shouldAcceptIncomingRoomState()` guarantee forward transitions are always accepted and stale snapshots from older rounds are always rejected.

### Round (Unique Per-Match Instance)
Represents one individual match played inside the session:
- **Unique Round Identity**: `${roomCode}_r${roundNumber}` (and `snake_${roomCode}_r${roundNumber}_${startedAt}` for real-time Snake).
- **Verified Match History & Rankings**: Recorded atomically via `recordVerifiedMultiplayerMatchForPlayer` (`src/logic/matchRecording.ts`) ONLY after Firestore commits `room.status === 'completed'`. Each round produces a unique immutable `resultId` (`mp_{gameId}_{roomCode}_r{roundNumber}_{uid}`) so multiple rounds in one session are each recorded independently without overwriting previous rounds or allowing duplicate submissions.

---

## 2. Game-Specific Configuration & Player Limits (No Universal Override)

While all multiplayer games share the same session lifecycle, **no universal player limit or universal gameplay rule overrides game-specific requirements**.

Each game explicitly declares its own limits in `GAME_PLAYER_LIMITS` (`src/types/multiplayer.ts`) and enforces its own rules:

| Game | Player Limits | Configuration | Input / Control Model | Sync Strategy | Completion & Winner |
| --- | --- | --- | --- | --- | --- |
| **Tic-Tac-Toe** | 2 players (exact) | Classic 3×3 | Turn-based cell click | Atomic Firestore transaction | 3-in-a-row or draw |
| **Memory Match** *(Reference)* | 2–8 players | Host-configured 10–100 even cards + min/max players | Turn-based card flip | Atomic Firestore transaction | All pairs matched; highest pairs wins / tie |
| **Neon Snake** | 2–10 players | 26×26 wraparound arena with shared obstacles & apples | Real-time directional (Keyboard + Touch Swipe) | Host-authoritative RTDB WebSocket (Firestore fallback) + 60 FPS interpolated Canvas | Last surviving snake wins / highest score or draw |
| **Future Games** | Game-defined min/max | Game-specific validated schema | Game-specific | Turn-based Firestore OR Real-time RTDB/WebSocket | Game-specific authoritative result |

Shared multiplayer infrastructure MUST read and respect each game's declared limits and configuration rather than hardcoding one game's limits across others.

---

## 3. Shared Reusable Infrastructure

Every multiplayer game MUST reuse:
1. **Session & Lifecycle Service** (`src/logic/multiplayerRoom.ts`): `createMultiplayerRoom`, `joinMultiplayerRoom`, `reconnectToMultiplayerRoom`, `returnRoomToWaiting`, `togglePlayerReady`, `leaveMultiplayerRoom`, `closeMultiplayerRoom`, `shouldAcceptIncomingRoomState`.
2. **Real-Time Room Hook** (`src/hooks/useMultiplayerRoom.ts`): Manages auth session, Firestore subscription, heartbeats, reconnection, and stale-snapshot protection.
3. **Shared Lobby & Waiting Room UI** (`src/components/multiplayer/MultiplayerLobbyAndWaitingRoom.tsx`): Session creation, code join, shareable invite links, participant roster with `ArcadeLevelBadge`, ready indicators, host Start/Close controls, and guest Leave controls.
4. **Social Layer** (`src/components/multiplayer/RoomSocialBar.tsx`): Real-time reactions and room chat scoped to `rooms/{roomCode}`.
5. **Authoritative Match Recording** (`src/logic/matchRecording.ts`): Cross-checked by `firestore.rules` against `rooms/{roomCode}` (`status == 'completed'`), updating `gameHistory`, `gameStats`, and `leaderboardEntries` (`weekly`, `monthly`, `all-time`) with an independent 3-match qualification threshold per game.

---

## 3. Synchronization Strategy by Game Type

- **Turn-Based Games (Memory Match, Tic-Tac-Toe)**:
  - Authoritative state lives directly inside `rooms/{roomCode}` (`memoryMatchState` / `ticTacToeState`) and is mutated via atomic Firestore transactions validated by `firestore.rules` (`currentTurnUid == request.auth.uid`).
- **Real-Time Continuous Games (Neon Snake)**:
  - **Control Plane**: `rooms/{roomCode}` manages waiting room, start, authoritative completion (`snakeMatchResult`), return to waiting room, and session close.
  - **Real-Time Data Plane (`src/logic/snakeMultiplayerSync.ts`)**:
    - Single host-authoritative simulation (`snakeRealtimeEngine.ts`). Non-hosts NEVER run independent collision/winner calculations.
    - Uses **Firebase Realtime Database WebSockets** automatically when `VITE_FIREBASE_DATABASE_URL` is configured, with seamless fallback to Firestore subcollections (`rooms/{roomCode}/snakeState/current` host-write/member-read and `rooms/{roomCode}/snakeInputs/{uid}` self-write/member-read).
    - Renders on a **60 FPS `requestAnimationFrame` interpolated `<canvas>`** (`SnakeArenaCanvas.tsx`), completely decoupled from React DOM reconciliation, with wrap-aware segment interpolation and bounded 2-tick visual glide on joined clients.

---

## 4. Multiplayer Game Development Readiness Checklist

Every new or updated multiplayer game MUST pass all items before release:

- [ ] Uses the shared multiplayer session lifecycle (`rooms/{roomCode}`).
- [ ] Uses the shared session creation process (`createMultiplayerRoom`).
- [ ] Uses the shared session code mechanism (single immutable 6-char code per session).
- [ ] Supports joining via session code and invite link.
- [ ] Enforces game-specific player limits (`GAME_PLAYER_LIMITS`).
- [ ] Prevents duplicate participants.
- [ ] Uses stable participant identity (Firebase Auth UID).
- [ ] Has a distinct waiting-room state (`MultiplayerLobbyAndWaitingRoom`).
- [ ] Host controls are correctly enforced (UI + Firestore Rules).
- [ ] Game configuration is validated (Zod + Firestore Rules).
- [ ] Round initialization is synchronized across all participants.
- [ ] Uses a unique round identifier (`roundNumber` / `sessionId`).
- [ ] Uses authoritative multiplayer state (no competing client states).
- [ ] Prevents competing client game-over or winner declarations.
- [ ] Handles concurrent updates safely (transactions or per-UID input channels).
- [ ] Handles disconnections gracefully without silently kicking players.
- [ ] Handles reconnections / page refresh cleanly.
- [ ] Handles stale snapshots (`shouldAcceptIncomingRoomState` / monotonic ticks).
- [ ] Prevents duplicate round initialization.
- [ ] Prevents duplicate result recording (idempotent `resultId`).
- [ ] Game completion is authoritative and committed to `rooms/{roomCode}`.
- [ ] Results are synchronized and identical on all clients.
- [ ] Completed round results are preserved in history when returning to waiting room.
- [ ] Return to waiting room transitions cleanly (`completed` round `N` → `waiting` round `N+1`).
- [ ] Same session code works for subsequent rounds.
- [ ] New players can join between rounds while `status === 'waiting'`.
- [ ] Host can start another round with fresh state.
- [ ] Host can explicitly end/close the session (`status === 'closed'`).
- [ ] Non-host players can leave cleanly.
- [ ] Mobile controls work (touch/swipe where applicable).
- [ ] Mobile layout is responsive (including `ArcadeLevelBadge` beside usernames).
- [ ] Performance has been tested (decoupled 60 FPS rendering for real-time games).
- [ ] Firestore Security Rules are reviewed and tested.
- [ ] Verified multiplayer result recording works (`recordVerifiedMultiplayerMatchForPlayer`).
- [ ] Leaderboard integration works with independent 3-match per-game qualification.
- [ ] Automated tests cover full lifecycle transitions (host + non-host).
- [ ] Two-client live testing on separate devices has been performed before release.

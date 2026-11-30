/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect } from 'react';
import {
  Copy,
  Check,
  Share2,
  Link2,
  Crown,
  Users,
  Play,
  XCircle,
  LogOut,
  Wifi,
  WifiOff,
  Loader2,
  AlertTriangle,
  PlusCircle,
  KeyRound,
  Sparkles,
} from 'lucide-react';
import {
  MultiplayerGameType,
  MultiplayerRoomDocument,
  MemoryMultiplayerPlayerCount,
  MemoryRoomSettings,
  DEFAULT_MEMORY_ROOM_SETTINGS,
  getRoomMemorySettings,
  getRoomMinimumPlayers,
  getMemoryPairCount,
} from '../../types/multiplayer';
import { MemoryRoomSettingsPanel } from './MemoryRoomSettingsPanel';
import { RoomSocialBar } from './RoomSocialBar';
import {
  isPlayerEffectivelyConnected,
  normalizeRoomCode,
  sanitizeNickname,
  isValidNickname,
  isValidRoomCodeFormat,
  buildRoomInvitationShareData,
  parseRoomInvitationFromUrl,
  clearRoomInvitationFromUrl,
  MULTIPLAYER_USER_MESSAGES,
} from '../../logic/multiplayerRoom';
import type {
  InvitationRoomInfo,
  InvitationValidationState,
} from '../../hooks/useMultiplayerRoom';
import { useAudio } from '../../context/AudioContext';
import { useAuth } from '../../context/AuthContext';
import {
  subscribeToUserArcadeRooms,
  startArcadeRoomGameSession,
} from '../../logic/arcadeRooms';
import type { PersistentArcadeRoom } from '../../types/arcadeRoom';

export interface MultiplayerLobbyAndWaitingRoomProps {
  gameType: MultiplayerGameType;
  gameTitle: string;
  room: MultiplayerRoomDocument | null;
  uid: string | null;
  isHost: boolean;
  isLoading: boolean;
  isReconnecting: boolean;
  isSynchronizing?: boolean;
  isConnected?: boolean;
  failedReconnectRoomCode?: string | null;
  onRetryReconnect?: () => Promise<void>;
  error: string | null;
  preferredNickname: string;
  invitedRoomCode?: string | null;
  invitationStatus?: InvitationValidationState;
  invitationRoomInfo?: InvitationRoomInfo | null;
  onDismissInvitation?: () => void;
  onCreateRoom: (params: {
    nickname: string;
    maxPlayers?: MemoryMultiplayerPlayerCount;
    memorySettings?: Partial<MemoryRoomSettings>;
  }) => Promise<MultiplayerRoomDocument | null>;
  onJoinRoom: (params: {
    roomCode: string;
    nickname: string;
  }) => Promise<MultiplayerRoomDocument | null>;
  onUpdateRoomSettings?: (
    settings: MemoryRoomSettings
  ) => Promise<MultiplayerRoomDocument | null>;
  onToggleReady?: (isReady: boolean) => Promise<void>;
  onStartGame: () => Promise<void>;
  onLeaveRoom: () => Promise<void>;
  onCloseRoom: () => Promise<void>;
  onClearError: () => void;
}

export const MultiplayerLobbyAndWaitingRoom: React.FC<
  MultiplayerLobbyAndWaitingRoomProps
> = ({
  gameType,
  gameTitle,
  room,
  uid,
  isHost,
  isLoading,
  isReconnecting,
  isSynchronizing = false,
  isConnected = true,
  failedReconnectRoomCode = null,
  onRetryReconnect,
  error,
  preferredNickname,
  invitedRoomCode,
  invitationStatus = 'idle',
  invitationRoomInfo = null,
  onDismissInvitation,
  onCreateRoom,
  onJoinRoom,
  onUpdateRoomSettings,
  onToggleReady,
  onStartGame,
  onLeaveRoom,
  onCloseRoom,
  onClearError,
}) => {
  const { playClick } = useAudio();
  const { uid: authUid, profile: authProfile, isSignedInAccount } = useAuth();
  const [myPersistentRooms, setMyPersistentRooms] = useState<PersistentArcadeRoom[]>([]);

  useEffect(() => {
    if (!isSignedInAccount || !authUid || room) {
      setMyPersistentRooms([]);
      return;
    }
    const unsub = subscribeToUserArcadeRooms(authUid, {
      onData: (items) => setMyPersistentRooms(items),
    });
    return () => unsub();
  }, [isSignedInAccount, authUid, room]);

  // Detect invitation code either from hook prop or directly from browser URL
  const initialInvitedCode = (() => {
    if (invitedRoomCode) return invitedRoomCode;
    const parsed = parseRoomInvitationFromUrl();
    if (parsed && parsed.gameType === gameType) {
      return parsed.normalizedRoomCode || parsed.rawRoomParam.toUpperCase();
    }
    return '';
  })();

  const [lobbyTab, setLobbyTab] = useState<'create' | 'join'>(() =>
    initialInvitedCode ? 'join' : 'create'
  );
  const [nickname, setNickname] = useState<string>(preferredNickname || '');
  const [roomCodeInput, setRoomCodeInput] = useState<string>(
    () => initialInvitedCode
  );
  const [memorySettingsDraft, setMemorySettingsDraft] = useState<MemoryRoomSettings>(() => ({
    ...DEFAULT_MEMORY_ROOM_SETTINGS,
  }));
  const [isSavingSettings, setIsSavingSettings] = useState<boolean>(false);
  const [copiedCode, setCopiedCode] = useState<boolean>(false);
  const [copiedInviteLink, setCopiedInviteLink] = useState<boolean>(false);
  const [sharedFeedback, setSharedFeedback] = useState<boolean>(false);
  const [localValidationError, setLocalValidationError] = useState<string | null>(
    null
  );
  const [nowMs, setNowMs] = useState<number>(() => Date.now());

  useEffect(() => {
    if (preferredNickname && !nickname) {
      setNickname(preferredNickname);
    }
  }, [preferredNickname, nickname]);

  // Automatically switch to Join with Code tab and prefill room code when an invitation link is opened
  useEffect(() => {
    if (invitedRoomCode) {
      setLobbyTab('join');
      setRoomCodeInput(invitedRoomCode);
    }
  }, [invitedRoomCode]);

  // Refresh clock periodically in waiting room to reflect live connection status
  useEffect(() => {
    if (!room) return;
    const interval = setInterval(() => {
      setNowMs(Date.now());
    }, 5000);
    return () => clearInterval(interval);
  }, [room]);

  const handleCopyRoomCode = async () => {
    if (!room) return;
    playClick();
    try {
      await navigator.clipboard.writeText(room.roomCode);
      setCopiedCode(true);
      setTimeout(() => setCopiedCode(false), 2000);
    } catch {
      setCopiedCode(false);
    }
  };

  const handleCopyInviteLink = async () => {
    if (!room) return;
    playClick();
    const shareData = buildRoomInvitationShareData({
      roomCode: room.roomCode,
      gameType,
      gameTitle,
    });
    try {
      await navigator.clipboard.writeText(shareData.invitationUrl);
      setCopiedInviteLink(true);
      setTimeout(() => setCopiedInviteLink(false), 2000);
    } catch {
      setCopiedInviteLink(false);
    }
  };

  const handleShareRoom = async () => {
    if (!room) return;
    playClick();
    const shareData = buildRoomInvitationShareData({
      roomCode: room.roomCode,
      gameType,
      gameTitle,
    });

    if (typeof navigator !== 'undefined' && typeof navigator.share === 'function') {
      try {
        await navigator.share({
          title: shareData.title,
          text: shareData.message,
          url: shareData.invitationUrl,
        });
        setSharedFeedback(true);
        setTimeout(() => setSharedFeedback(false), 2000);
        return;
      } catch {
        // Fall back to clipboard if user cancels or native share fails
      }
    }

    try {
      await navigator.clipboard.writeText(shareData.message);
      setSharedFeedback(true);
      setTimeout(() => setSharedFeedback(false), 2000);
    } catch {
      // ignore
    }
  };

  const handleResetInvitation = () => {
    playClick();
    setLocalValidationError(null);
    onClearError();
    if (onDismissInvitation) {
      onDismissInvitation();
    } else {
      clearRoomInvitationFromUrl();
    }
    setRoomCodeInput('');
    setLobbyTab('join');
  };

  const handleCreateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isLoading) return;
    playClick();
    onClearError();
    setLocalValidationError(null);

    const cleanedNickname = sanitizeNickname(nickname);
    if (!isValidNickname(cleanedNickname)) {
      setLocalValidationError(MULTIPLAYER_USER_MESSAGES.INVALID_NICKNAME);
      return;
    }

    await onCreateRoom({
      nickname: cleanedNickname,
      maxPlayers:
        gameType === 'memory-match'
          ? (memorySettingsDraft.maxPlayers as MemoryMultiplayerPlayerCount)
          : 2,
      ...(gameType === 'memory-match' ? { memorySettings: memorySettingsDraft } : {}),
    });
  };

  const handleJoinSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isLoading) return;
    playClick();
    onClearError();
    setLocalValidationError(null);

    const cleanedNickname = sanitizeNickname(nickname);
    if (!isValidNickname(cleanedNickname)) {
      setLocalValidationError(MULTIPLAYER_USER_MESSAGES.INVALID_NICKNAME);
      return;
    }

    const normalizedCode = normalizeRoomCode(roomCodeInput);
    if (!isValidRoomCodeFormat(normalizedCode)) {
      setLocalValidationError(MULTIPLAYER_USER_MESSAGES.INVALID_ROOM_CODE);
      return;
    }

    await onJoinRoom({
      roomCode: normalizedCode,
      nickname: cleanedNickname,
    });
  };

  if (isReconnecting) {
    return (
      <div className="bg-[#292342]/90 border-2 border-[#56E0CB]/40 rounded-2xl p-6 sm:p-8 text-center max-w-xl mx-auto shadow-[0_0_30px_rgba(86,224,203,0.12)]">
        <Loader2 className="w-8 h-8 text-[#56E0CB] animate-spin mx-auto mb-3" />
        <p className="font-['Press_Start_2P'] text-xs text-[#56E0CB] uppercase tracking-wider mb-2">
          Reconnecting Room...
        </p>
        <p className="text-sm text-[#FFF0D7]/70">
          Restoring your active multiplayer session and player slot.
        </p>
      </div>
    );
  }

  // WAITING ROOM VIEW
  if (room && room.status === 'waiting') {
    const joinedPlayers = room.playerOrder
      .map((playerUid) => room.players[playerUid])
      .filter(Boolean);
    const joinedCount = joinedPlayers.length;
    const memorySettings =
      gameType === 'memory-match' ? getRoomMemorySettings(room) : null;
    const requiredCount = memorySettings ? memorySettings.maxPlayers : room.maxPlayers;
    const minRequired = getRoomMinimumPlayers(room);
    const hasMinimumPlayers = joinedCount >= minRequired;
    const isRoomFull = joinedCount >= requiredCount;
    const allPlayersConnected = joinedPlayers.every((p) =>
      isPlayerEffectivelyConnected(p, nowMs)
    );
    const canHostStart =
      isHost && hasMinimumPlayers && allPlayersConnected && !isLoading && !isSavingSettings;

    const emptySlotsCount = Math.max(0, requiredCount - joinedCount);

    const handleWaitingSettingsChange = async (nextSettings: MemoryRoomSettings) => {
      if (!onUpdateRoomSettings || !isHost) return;
      setIsSavingSettings(true);
      try {
        await onUpdateRoomSettings(nextSettings);
      } finally {
        setIsSavingSettings(false);
      }
    };

    return (
      <div
        className="bg-[#292342]/90 border-2 border-[#56E0CB]/40 rounded-2xl p-4 sm:p-6 max-w-2xl mx-auto shadow-[0_0_35px_rgba(86,224,203,0.12)]"
        data-testid="multiplayer-waiting-room"
      >
        {/* Top Banner: Game, Capacity, Minimum & Status */}
        <div className="flex flex-wrap items-center justify-between gap-2 pb-4 mb-4 border-b border-[#FFF0D7]/10">
          <div className="flex flex-wrap items-center gap-2">
            <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-[#56E0CB]/15 border border-[#56E0CB]/40 text-[#56E0CB] font-['Press_Start_2P'] text-[9px] uppercase">
              <Sparkles className="w-3 h-3" />
              {gameTitle} Lobby
            </span>
            <span
              className="px-2.5 py-1 rounded-full bg-[#FFF0D7]/10 border border-[#FFF0D7]/25 text-[#FFF0D7] text-xs font-semibold"
              data-testid="waiting-room-capacity-info"
            >
              Max {requiredCount}P · Min {minRequired}P Required
            </span>
            {memorySettings && (
              <span
                className="px-2.5 py-1 rounded-full bg-[#FFC66D]/15 border border-[#FFC66D]/40 text-[#FFC66D] text-xs font-semibold"
                data-testid="waiting-room-board-preview"
              >
                {memorySettings.cardCount} Cards ({getMemoryPairCount(memorySettings.cardCount)}{' '}
                Pairs)
              </span>
            )}
          </div>

          <div className="flex items-center gap-1.5 text-xs font-semibold text-[#FFF0D7]/80">
            {(isSynchronizing || isConnected === false) && (
              <span
                className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-[#FFC66D]/15 border border-[#FFC66D]/40 text-[#FFC66D] text-[10px] font-semibold animate-pulse"
                data-testid="waiting-room-sync-indicator"
              >
                <Loader2 className="w-3 h-3 animate-spin" />
                {isConnected === false ? 'Reconnecting...' : 'Syncing...'}
              </span>
            )}
            <Users className="w-4 h-4 text-[#56E0CB]" />
            <span data-testid="waiting-room-player-count">
              {joinedCount} of {requiredCount} players joined
            </span>
          </div>
        </div>

        {/* Readiness Status Banner */}
        <div
          className={`mb-4 px-3.5 py-2.5 rounded-xl border text-xs sm:text-sm font-semibold flex items-center justify-between gap-2 ${
            hasMinimumPlayers
              ? 'bg-[#56E0CB]/15 border-[#56E0CB]/50 text-[#56E0CB]'
              : 'bg-[#FFC66D]/12 border-[#FFC66D]/40 text-[#FFC66D]'
          }`}
          role="status"
          data-testid="waiting-room-status-banner"
        >
          <span>
            {hasMinimumPlayers
              ? `${joinedCount} of ${requiredCount} players joined – Ready to start!`
              : `${joinedCount} of ${requiredCount} players joined – Waiting for ${
                  minRequired - joinedCount
                } more player${
                  minRequired - joinedCount === 1 ? '' : 's'
                } (minimum ${minRequired} required)`}
          </span>
          {hasMinimumPlayers && !isRoomFull && (
            <span className="text-[11px] text-[#FFF0D7]/75 font-normal">
              Up to {requiredCount - joinedCount} more can still join
            </span>
          )}
        </div>

        {/* Error Banner */}
        {(error || localValidationError) && (
          <div
            role="alert"
            className="mb-4 p-3 rounded-xl bg-[#FF776E]/15 border border-[#FF776E] text-[#FFF0D7] text-xs sm:text-sm flex items-start gap-2.5"
          >
            <AlertTriangle className="w-4 h-4 text-[#FF776E] shrink-0 mt-0.5" />
            <span>{error || localValidationError}</span>
          </div>
        )}

        {/* Room Code Box */}
        <div className="bg-[#171329] border-2 border-[#FFC66D]/50 rounded-xl p-4 sm:p-5 mb-5 text-center">
          <p className="text-[10px] font-['Press_Start_2P'] text-[#FFC66D] uppercase tracking-widest mb-2">
            Room Access Code
          </p>
          <div
            className="font-['Press_Start_2P'] text-2xl sm:text-3xl text-[#FFF0D7] tracking-[0.25em] select-all py-1"
            data-testid="waiting-room-code"
          >
            {room.roomCode}
          </div>
          <p className="text-xs text-[#FFF0D7]/60 mt-1 mb-4">
            Share this code with your {requiredCount === 2 ? 'opponent' : 'friends'} to join the match
          </p>

          <div className="flex flex-wrap items-center justify-center gap-2.5">
            <button
              type="button"
              onClick={handleCopyRoomCode}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[#292342] hover:bg-[#56E0CB]/20 border border-[#56E0CB]/50 text-[#56E0CB] text-xs font-bold transition-all cursor-pointer"
              data-testid="copy-room-code-btn"
            >
              {copiedCode ? (
                <>
                  <Check className="w-3.5 h-3.5 text-[#56E0CB]" />
                  Copied!
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5" />
                  Copy Code
                </>
              )}
            </button>

            <button
              type="button"
              onClick={handleCopyInviteLink}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[#292342] hover:bg-[#56E0CB]/20 border border-[#56E0CB]/50 text-[#56E0CB] text-xs font-bold transition-all cursor-pointer"
              data-testid="copy-invite-link-btn"
            >
              {copiedInviteLink ? (
                <>
                  <Check className="w-3.5 h-3.5 text-[#56E0CB]" />
                  Link Copied!
                </>
              ) : (
                <>
                  <Link2 className="w-3.5 h-3.5" />
                  Copy Link
                </>
              )}
            </button>

            <button
              type="button"
              onClick={handleShareRoom}
              className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-[#292342] hover:bg-[#FFC66D]/20 border border-[#FFC66D]/50 text-[#FFC66D] text-xs font-bold transition-all cursor-pointer"
              data-testid="share-room-btn"
            >
              {sharedFeedback ? (
                <>
                  <Check className="w-3.5 h-3.5 text-[#FFC66D]" />
                  Invite Copied!
                </>
              ) : (
                <>
                  <Share2 className="w-3.5 h-3.5" />
                  Share Room
                </>
              )}
            </button>
          </div>
        </div>

        {/* Host-Controlled Memory Match Settings (editable by host, live read-only for guests) */}
        {memorySettings && (
          <div className="mb-5">
            <MemoryRoomSettingsPanel
              settings={memorySettings}
              canEdit={isHost && Boolean(onUpdateRoomSettings)}
              heading={isHost ? 'Room Settings (Editable)' : 'Room Settings'}
              lockedReason="Host Controlled"
              joinedPlayerCount={joinedCount}
              isSaving={isSavingSettings}
              onChange={(next) => void handleWaitingSettingsChange(next)}
              showLargeBoardNotice={true}
            />
          </div>
        )}

        {/* Joined Players List */}
        <div className="mb-6">
          {room.lastCompletedRound && (
            <div
              className="mb-3 p-3 rounded-xl bg-[#FFC66D]/12 border border-[#FFC66D]/50 text-xs text-[#FFF0D7] flex flex-wrap items-center justify-between gap-2"
              data-testid="waiting-room-last-round-summary"
            >
              <span className="font-semibold text-[#FFC66D]">
                {room.lastCompletedRound.summaryText}
              </span>
              <span className="text-[11px] text-[#FFF0D7]/70">
                Preparing Round {room.roundNumber ?? room.lastCompletedRound.roundNumber + 1} · New players can join now
              </span>
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
            <h3 className="font-['Press_Start_2P'] text-[10px] text-[#FFF0D7]/70 uppercase tracking-wider">
              Arcade Roster ({joinedCount}/{requiredCount}) · {emptySlotsCount} slot{emptySlotsCount === 1 ? '' : 's'} open
            </h3>
            <span className="text-[11px] font-semibold text-[#56E0CB]" data-testid="waiting-room-ready-summary">
              {joinedPlayers.filter((p) => p.isHost || p.isReady !== false).length}/{joinedCount} ready
            </span>
          </div>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            {joinedPlayers.map((player, index) => {
              const connected = isPlayerEffectivelyConnected(player, nowMs);
              const isMe = player.uid === uid;

              return (
                <div
                  key={player.uid}
                  className={`flex items-center justify-between p-3 rounded-xl border ${
                    isMe
                      ? 'bg-[#171329] border-[#56E0CB]/60'
                      : 'bg-[#171329]/70 border-[#FFF0D7]/15'
                  }`}
                  data-testid={`waiting-player-${index}`}
                >
                  <div className="flex items-center gap-2.5 min-w-0">
                    <div
                      className={`w-8 h-8 rounded-lg flex items-center justify-center font-['Press_Start_2P'] text-xs shrink-0 ${
                        index === 0
                          ? 'bg-[#3B82F6]/20 text-[#3B82F6] border border-[#3B82F6]/40'
                          : index === 1
                          ? 'bg-[#EF4444]/20 text-[#EF4444] border border-[#EF4444]/40'
                          : index === 2
                          ? 'bg-[#22C55E]/20 text-[#22C55E] border border-[#22C55E]/40'
                          : index === 3
                          ? 'bg-[#A855F7]/20 text-[#A855F7] border border-[#A855F7]/40'
                          : index === 4
                          ? 'bg-[#F97316]/20 text-[#F97316] border border-[#F97316]/40'
                          : index === 5
                          ? 'bg-[#EC4899]/20 text-[#EC4899] border border-[#EC4899]/40'
                          : index === 6
                          ? 'bg-[#EAB308]/20 text-[#EAB308] border border-[#EAB308]/40'
                          : 'bg-[#06B6D4]/20 text-[#06B6D4] border border-[#06B6D4]/40'
                      }`}
                    >
                      {player.symbol ?? `P${index + 1}`}
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="font-bold text-sm text-[#FFF0D7] truncate">
                          {player.nickname}
                        </span>
                        {isMe && (
                          <span className="px-1.5 py-0.5 rounded bg-[#56E0CB]/20 text-[#56E0CB] text-[10px] font-bold">
                            YOU
                          </span>
                        )}
                      </div>
                      <div className="flex items-center gap-1.5 mt-0.5 flex-wrap">
                        {player.isHost && (
                          <span className="inline-flex items-center gap-1 text-[10px] text-[#FFC66D] font-semibold">
                            <Crown className="w-3 h-3" />
                            HOST
                          </span>
                        )}
                        <span
                          className={`inline-flex items-center gap-1 text-[10px] font-semibold ${
                            player.isHost || player.isReady !== false
                              ? 'text-[#56E0CB]'
                              : 'text-[#FFC66D]/80'
                          }`}
                          data-testid={`waiting-player-ready-${index}`}
                        >
                          {player.isHost || player.isReady !== false ? '● Ready' : '○ Not Ready'}
                        </span>
                      </div>
                    </div>
                  </div>

                  {/* Connection Status Pill */}
                  <span
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-semibold shrink-0 ${
                      connected
                        ? 'bg-[#56E0CB]/15 text-[#56E0CB] border border-[#56E0CB]/30'
                        : 'bg-[#FF776E]/15 text-[#FF776E] border border-[#FF776E]/30'
                    }`}
                  >
                    {connected ? (
                      <>
                        <Wifi className="w-3 h-3" />
                        Online
                      </>
                    ) : (
                      <>
                        <WifiOff className="w-3 h-3" />
                        Offline
                      </>
                    )}
                  </span>
                </div>
              );
            })}

            {/* Empty Player Slots */}
            {Array.from({ length: emptySlotsCount }).map((_, idx) => (
              <div
                key={`empty-${idx}`}
                className="flex items-center justify-between p-3 rounded-xl border border-dashed border-[#FFF0D7]/20 bg-[#171329]/30 text-[#FFF0D7]/40"
              >
                <div className="flex items-center gap-2.5">
                  <div className="w-8 h-8 rounded-lg border border-dashed border-[#FFF0D7]/20 flex items-center justify-center font-['Press_Start_2P'] text-[10px]">
                    ?
                  </div>
                  <span className="text-xs font-medium italic">
                    Waiting for player...
                  </span>
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Waiting Room Social: Live Reactions & Persistent Room Chat */}
        <div className="mb-5">
          <RoomSocialBar room={room} uid={uid} isHost={isHost} compact={true} />
        </div>

        {/* Host & Guest Actions */}
        {isHost ? (
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 pt-4 border-t border-[#FFF0D7]/10">
            <button
              type="button"
              onClick={() => {
                playClick();
                void onCloseRoom();
              }}
              disabled={isLoading}
              className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-[#171329] hover:bg-[#FF776E]/20 border border-[#FF776E]/50 text-[#FF776E] text-xs font-bold transition-all cursor-pointer disabled:opacity-50"
              data-testid="host-close-room-btn"
            >
              <XCircle className="w-4 h-4" />
              Close Room
            </button>

            <button
              type="button"
              onClick={() => {
                playClick();
                void onStartGame();
              }}
              disabled={!canHostStart}
              className={`inline-flex items-center justify-center gap-2 px-6 py-3 rounded-xl font-['Press_Start_2P'] text-xs uppercase transition-all ${
                canHostStart
                  ? 'bg-[#FF776E] hover:bg-[#ff8d85] text-[#171329] shadow-[0_0_20px_rgba(255,119,110,0.4)] cursor-pointer'
                  : 'bg-[#171329] border border-[#FFF0D7]/20 text-[#FFF0D7]/40 cursor-not-allowed'
              }`}
              data-testid="host-start-game-btn"
            >
              {isLoading ? (
                <Loader2 className="w-4 h-4 animate-spin" />
              ) : (
                <Play className="w-4 h-4 fill-current" />
              )}
              {hasMinimumPlayers
                ? 'Start Match'
                : `Need ${minRequired - joinedCount} More (Min ${minRequired})`}
            </button>
          </div>
        ) : (
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-3 pt-4 border-t border-[#FFF0D7]/10">
            <div className="flex items-center gap-2 text-xs text-[#FFC66D]">
              <Loader2 className="w-4 h-4 animate-spin shrink-0" />
              <span>
                {hasMinimumPlayers
                  ? `${joinedCount} of ${requiredCount} players joined – Ready to start! Waiting for the host...`
                  : `Waiting for ${
                      minRequired - joinedCount
                    } more player(s) to join (minimum ${minRequired} required)...`}
              </span>
            </div>

            <div className="flex items-center gap-2 shrink-0">
              {onToggleReady && uid && room.players[uid] && (
                <button
                  type="button"
                  onClick={() => {
                    playClick();
                    const currentlyReady = room.players[uid]?.isReady !== false;
                    void onToggleReady(!currentlyReady);
                  }}
                  disabled={isLoading}
                  data-testid="guest-toggle-ready-btn"
                  className={`inline-flex items-center justify-center gap-1.5 px-4 py-2.5 rounded-xl text-xs font-bold transition-all cursor-pointer border ${
                    room.players[uid]?.isReady !== false
                      ? 'bg-[#56E0CB]/20 border-[#56E0CB] text-[#56E0CB]'
                      : 'bg-[#FFC66D] border-[#FFC66D] text-[#171329]'
                  }`}
                >
                  {room.players[uid]?.isReady !== false ? 'Ready ✓' : 'Mark Ready'}
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  playClick();
                  void onLeaveRoom();
                }}
                disabled={isLoading}
                className="inline-flex items-center justify-center gap-2 px-4 py-2.5 rounded-xl bg-[#171329] hover:bg-[#FF776E]/20 border border-[#FFF0D7]/25 text-[#FFF0D7]/80 text-xs font-bold transition-all cursor-pointer"
                data-testid="guest-leave-room-btn"
              >
                <LogOut className="w-4 h-4" />
                Leave Room
              </button>
            </div>
          </div>
        )}
      </div>
    );
  }

  // LOBBY ENTRY VIEW (Create or Join Room — Registered users see My Arcade Rooms first)
  return (
    <div
      className="bg-[#292342]/90 border-2 border-[#56E0CB]/30 rounded-2xl p-4 sm:p-6 max-w-xl mx-auto shadow-[0_0_30px_rgba(23,19,41,0.6)]"
      data-testid="multiplayer-lobby-entry"
    >
      {/* Registered Player: Select Existing Persistent Virtual Arcade Room First */}
      {isSignedInAccount && authProfile && myPersistentRooms.length > 0 && (
        <div
          className="mb-5 p-3.5 rounded-xl bg-[#171329] border border-[#56E0CB]/45 space-y-2.5"
          data-testid="lobby-my-arcade-rooms"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="font-['Press_Start_2P'] text-[9px] text-[#56E0CB] uppercase">
              My Arcade Rooms ({myPersistentRooms.length})
            </span>
            <span className="text-[11px] text-[#FFF0D7]/60">Select an existing room</span>
          </div>
          <div className="space-y-1.5 max-h-40 overflow-y-auto arcade-scrollbar">
            {myPersistentRooms.slice(0, 5).map((arcRoom) => (
              <div
                key={arcRoom.id}
                className="flex items-center justify-between gap-2 px-3 py-2 rounded-lg bg-[#201A36] border border-[#3D345F]"
              >
                <div className="min-w-0">
                  <p className="text-xs font-bold text-[#FFF0D7] truncate">{arcRoom.name}</p>
                  <p className="text-[10px] text-[#FFF0D7]/60">
                    Code {arcRoom.inviteCode} · {arcRoom.memberUids.length} member{arcRoom.memberUids.length === 1 ? '' : 's'}
                  </p>
                </div>
                {arcRoom.activeSessionRoomCode ? (
                  <button
                    type="button"
                    onClick={() => {
                      playClick();
                      void onJoinRoom({
                        roomCode: arcRoom.activeSessionRoomCode!,
                        nickname: authProfile.username,
                      });
                    }}
                    className="px-2.5 py-1.5 rounded-lg bg-[#56E0CB] text-[#171329] text-[11px] font-bold shrink-0 cursor-pointer"
                  >
                    Join Active
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      playClick();
                      void (async () => {
                        try {
                          const { roomCode } = await startArcadeRoomGameSession({
                            arcadeRoomId: arcRoom.id,
                            gameType,
                            cardCount:
                              gameType === 'memory-match'
                                ? memorySettingsDraft.cardCount
                                : undefined,
                            hostNickname: authProfile.username,
                          });
                          await onJoinRoom({
                            roomCode,
                            nickname: authProfile.username,
                          });
                        } catch (err) {
                          setLocalValidationError(
                            err instanceof Error
                              ? err.message
                              : 'Could not launch game session in this arcade room.'
                          );
                        }
                      })();
                    }}
                    className="px-2.5 py-1.5 rounded-lg bg-[#FFC66D] text-[#171329] text-[11px] font-bold shrink-0 cursor-pointer"
                  >
                    Launch {gameTitle}
                  </button>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
      {/* Create vs Join Toggle */}
      <div className="grid grid-cols-2 gap-2 p-1.5 bg-[#171329] rounded-xl border border-[#FFF0D7]/10 mb-5">
        <button
          type="button"
          onClick={() => {
            playClick();
            setLobbyTab('create');
            setLocalValidationError(null);
            onClearError();
          }}
          className={`flex items-center justify-center gap-2 py-2.5 px-3 rounded-lg text-xs sm:text-sm font-bold transition-all cursor-pointer ${
            lobbyTab === 'create'
              ? 'bg-[#FF776E] text-[#171329] shadow-[0_0_15px_rgba(255,119,110,0.35)]'
              : 'text-[#FFF0D7]/70 hover:text-[#FFF0D7]'
          }`}
          data-testid="tab-create-room"
        >
          <PlusCircle className="w-4 h-4" />
          Create Room
        </button>

        <button
          type="button"
          onClick={() => {
            playClick();
            setLobbyTab('join');
            setLocalValidationError(null);
            onClearError();
          }}
          className={`flex items-center justify-center gap-2 py-2.5 px-3 rounded-lg text-xs sm:text-sm font-bold transition-all cursor-pointer ${
            lobbyTab === 'join'
              ? 'bg-[#56E0CB] text-[#171329] shadow-[0_0_15px_rgba(86,224,203,0.35)]'
              : 'text-[#FFF0D7]/70 hover:text-[#FFF0D7]'
          }`}
          data-testid="tab-join-room"
        >
          <KeyRound className="w-4 h-4" />
          Join with Code
        </button>
      </div>

      {/* Invitation Checking / Ready Banner */}
      {invitationStatus === 'checking' && (
        <div
          role="status"
          className="mb-4 p-3 rounded-xl bg-[#56E0CB]/12 border border-[#56E0CB]/40 text-[#56E0CB] text-xs sm:text-sm flex items-center gap-2.5"
          data-testid="invitation-checking-banner"
        >
          <Loader2 className="w-4 h-4 animate-spin shrink-0" />
          <span>Checking room invitation...</span>
        </div>
      )}

      {invitationStatus === 'joinable' && invitationRoomInfo && !error && !localValidationError && (
        <div
          role="status"
          className="mb-4 p-3 rounded-xl bg-[#56E0CB]/15 border border-[#56E0CB]/50 text-[#FFF0D7] text-xs sm:text-sm flex items-start gap-2.5"
          data-testid="invitation-valid-banner"
        >
          <Sparkles className="w-4 h-4 text-[#56E0CB] shrink-0 mt-0.5" />
          <div>
            <p className="font-bold text-[#56E0CB]">
              Invited to Room {invitationRoomInfo.roomCode} ({invitationRoomInfo.joinedCount}/{invitationRoomInfo.maxPlayers} players)
            </p>
            <p className="text-[#FFF0D7]/80 text-xs mt-0.5">
              Enter your arcade nickname below and click Join Room to join {invitationRoomInfo.hostNickname}&apos;s match.
            </p>
          </div>
        </div>
      )}

      {/* Error Display */}
      {(error || localValidationError) && (
        <div
          role="alert"
          className="mb-4 p-3 rounded-xl bg-[#FF776E]/15 border border-[#FF776E] text-[#FFF0D7] text-xs sm:text-sm flex flex-col gap-2"
          data-testid="multiplayer-error-banner"
        >
          <div className="flex items-start gap-2.5">
            <AlertTriangle className="w-4 h-4 text-[#FF776E] shrink-0 mt-0.5" />
            <span>{error || localValidationError}</span>
          </div>
          {failedReconnectRoomCode && onRetryReconnect && (
            <div className="flex justify-end">
              <button
                type="button"
                onClick={() => void onRetryReconnect()}
                className="px-3 py-1.5 rounded-lg bg-[#56E0CB] hover:bg-[#6eead8] text-[#171329] text-xs font-bold transition-colors cursor-pointer"
                data-testid="retry-reconnect-btn"
              >
                Retry Reconnect ({failedReconnectRoomCode})
              </button>
            </div>
          )}
          {(invitationStatus === 'invalid' ||
            invitationStatus === 'unavailable' ||
            Boolean(invitedRoomCode)) && (
            <div className="flex justify-end">
              <button
                type="button"
                onClick={handleResetInvitation}
                className="px-3 py-1.5 rounded-lg bg-[#171329] hover:bg-[#292342] border border-[#FFF0D7]/25 text-[#56E0CB] text-xs font-bold transition-colors cursor-pointer"
                data-testid="invitation-reset-btn"
              >
                Enter Another Room Code
              </button>
            </div>
          )}
        </div>
      )}

      {lobbyTab === 'create' ? (
        <form onSubmit={handleCreateSubmit} className="space-y-4">
          <div>
            <label
              htmlFor="mp-create-nickname"
              className="block font-['Press_Start_2P'] text-[10px] text-[#FFF0D7]/80 uppercase tracking-wider mb-2"
            >
              Your Arcade Nickname
            </label>
            <input
              id="mp-create-nickname"
              type="text"
              maxLength={16}
              value={nickname}
              onChange={(e) => setNickname(e.target.value)}
              placeholder="e.g. PIXEL_ACE"
              className="w-full px-4 py-3 rounded-xl bg-[#171329] border-2 border-[#FFF0D7]/20 focus:border-[#FF776E] text-[#FFF0D7] text-sm font-semibold outline-none transition-colors"
              data-testid="input-nickname"
            />
          </div>

          {/* Flexible Memory Match Room Settings (Card Count 10–100 + Player Limits 2–8) */}
          {gameType === 'memory-match' && (
            <MemoryRoomSettingsPanel
              settings={memorySettingsDraft}
              canEdit={true}
              heading="Configure Match Settings"
              onChange={(next) => {
                playClick();
                setMemorySettingsDraft(next);
              }}
              showLargeBoardNotice={true}
            />
          )}

          <button
            type="submit"
            disabled={isLoading}
            className="w-full py-3.5 px-5 rounded-xl bg-[#FF776E] hover:bg-[#ff8d85] text-[#171329] font-['Press_Start_2P'] text-xs uppercase tracking-wider flex items-center justify-center gap-2.5 shadow-[0_0_20px_rgba(255,119,110,0.35)] transition-all cursor-pointer disabled:opacity-50"
            data-testid="submit-create-room"
          >
            {isLoading ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <PlusCircle className="w-4 h-4" />
            )}
            Create Multiplayer Room
          </button>
        </form>
      ) : (
        <form onSubmit={handleJoinSubmit} className="space-y-4">
          <div>
            <label
              htmlFor="mp-join-nickname"
              className="block font-['Press_Start_2P'] text-[10px] text-[#FFF0D7]/80 uppercase tracking-wider mb-2"
            >
              Your Arcade Nickname
            </label>
            <input
              id="mp-join-nickname"
              type="text"
              maxLength={16}
              value={nickname}
              onChange={(e) => setNickname(e.target.value)}
              placeholder="e.g. RETRO_STAR"
              className="w-full px-4 py-3 rounded-xl bg-[#171329] border-2 border-[#FFF0D7]/20 focus:border-[#56E0CB] text-[#FFF0D7] text-sm font-semibold outline-none transition-colors"
              data-testid="input-nickname"
            />
          </div>

          <div>
            <label
              htmlFor="mp-join-code"
              className="block font-['Press_Start_2P'] text-[10px] text-[#56E0CB] uppercase tracking-wider mb-2"
            >
              6-Character Room Code
            </label>
            <input
              id="mp-join-code"
              type="text"
              maxLength={8}
              value={roomCodeInput}
              onChange={(e) => setRoomCodeInput(e.target.value.toUpperCase())}
              placeholder="ABC234"
              className="w-full px-4 py-3 rounded-xl bg-[#171329] border-2 border-[#FFF0D7]/20 focus:border-[#56E0CB] text-[#FFF0D7] font-['Press_Start_2P'] text-base uppercase tracking-[0.2em] outline-none transition-colors"
              data-testid="input-room-code"
            />
          </div>

          <button
            type="submit"
            disabled={isLoading}
            className="w-full py-3.5 px-5 rounded-xl bg-[#56E0CB] hover:bg-[#6eead8] text-[#171329] font-['Press_Start_2P'] text-xs uppercase tracking-wider flex items-center justify-center gap-2.5 shadow-[0_0_20px_rgba(86,224,203,0.35)] transition-all cursor-pointer disabled:opacity-50"
            data-testid="submit-join-room"
          >
            {isLoading ? (
              <Loader2 className="w-4 h-4 animate-spin" />
            ) : (
              <KeyRound className="w-4 h-4" />
            )}
            Join Room
          </button>
        </form>
      )}
    </div>
  );
};

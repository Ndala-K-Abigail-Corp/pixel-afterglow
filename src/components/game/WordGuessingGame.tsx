/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import {
  ArrowLeft,
  Play,
  RotateCcw,
  SlidersHorizontal,
  Info,
  Trophy,
  Sparkles,
  X,
  Check,
  AlertCircle,
} from 'lucide-react';
import {
  DEFAULT_WORD_GUESSING_DIFFICULTY,
  WORD_GUESSING_DIFFICULTIES,
  WORD_GUESSING_DIFFICULTY_ORDER,
  appendLetterToInput,
  computeKeyboardLetterStates,
  createInitialWordGuessingState,
  getWordGuessingConfig,
  loadLocalWordGuessingStats,
  removeLetterFromInput,
  saveLocalWordGuessingResult,
  submitWordGuess,
  type LetterFeedback,
  type LocalWordGuessingStats,
  type WordGuessingDifficultyId,
  type WordGuessingState,
} from '../../logic/wordGuessing';
import { WordGuessingKeyboard } from './WordGuessingKeyboard';
import { WinCelebration } from '../common/WinCelebration';
import { VictoryCelebrationModal } from '../common/VictoryCelebrationModal';
import { useAudio } from '../../context/AudioContext';
import { useAuth } from '../../context/AuthContext';
import {
  buildGameResultId,
  recordPrivateSinglePlayerCompletion,
} from '../../logic/gameHistory';

export interface WordGuessingGameProps {
  onBackToHome: () => void;
  /** Optional deterministic secret word override for tests */
  initialSecretWord?: string;
}

function getTileStyleClasses(feedback: LetterFeedback | null, hasLetter: boolean): string {
  if (feedback === 'correct') {
    return 'bg-[#43C96A] text-[#171329] border-[#43C96A] shadow-[0_0_10px_rgba(67,201,106,0.28)]';
  }
  if (feedback === 'present') {
    return 'bg-[#FFC66D] text-[#171329] border-[#FFC66D] shadow-[0_0_8px_rgba(255,198,109,0.22)]';
  }
  if (feedback === 'absent') {
    return 'bg-[#1A1530] text-[#FFF0D7]/55 border-[#2E264A]';
  }
  if (hasLetter) {
    return 'bg-[#292342] text-[#FFF0D7] border-[#56E0CB]/75';
  }
  return 'bg-[#201A36] text-[#FFF0D7]/30 border-[#3D345F]';
}

function getFeedbackAriaSuffix(feedback: LetterFeedback | null): string {
  if (feedback === 'correct') return 'correct position';
  if (feedback === 'present') return 'present elsewhere';
  if (feedback === 'absent') return 'not in word';
  return 'not submitted';
}

/**
 * Viewport-aware tile dimension using CSS clamp() so the full 6-row grid + keyboard
 * fit comfortably inside 1366x768+ desktop viewports and mobile portrait/landscape
 * without requiring browser zoom adjustments.
 */
function getTileSizeCss(wordLength: number): string {
  if (wordLength === 4) {
    return 'clamp(42px, min(6.6dvh, 16vw), 56px)';
  }
  if (wordLength === 6) {
    return 'clamp(36px, min(6.1dvh, 13.2vw), 50px)';
  }
  return 'clamp(40px, min(6.4dvh, 14.8vw), 54px)';
}

export const WordGuessingGame: React.FC<WordGuessingGameProps> = ({
  onBackToHome,
  initialSecretWord,
}) => {
  const { playClick, playFlip, playMatch, playMismatch, playWin, playDraw, playReset } = useAudio();
  const { uid, isSignedInAccount } = useAuth();

  const [phase, setPhase] = useState<'setup' | 'playing'>('setup');
  const [selectedDifficulty, setSelectedDifficulty] = useState<WordGuessingDifficultyId>(
    DEFAULT_WORD_GUESSING_DIFFICULTY
  );
  const [gameState, setGameState] = useState<WordGuessingState>(() =>
    createInitialWordGuessingState({
      difficulty: DEFAULT_WORD_GUESSING_DIFFICULTY,
      secretWord: initialSecretWord,
    })
  );
  const [localStats, setLocalStats] = useState<LocalWordGuessingStats>(() =>
    loadLocalWordGuessingStats()
  );
  const [noticeMessage, setNoticeMessage] = useState<string | null>(null);
  const [isHelpOpen, setIsHelpOpen] = useState<boolean>(false);
  const [isResultModalOpen, setIsResultModalOpen] = useState<boolean>(false);
  const [isNewBest, setIsNewBest] = useState<boolean>(false);

  const isSubmittingRef = useRef<boolean>(false);
  const recordedOutcomeRef = useRef<boolean>(false);
  const sessionCounterRef = useRef<number>(1);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const helpTriggerRef = useRef<HTMLButtonElement | null>(null);
  const helpCloseRef = useRef<HTMLButtonElement | null>(null);

  const showNotice = useCallback((msg: string) => {
    setNoticeMessage(msg);
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = setTimeout(() => {
      setNoticeMessage(null);
      noticeTimerRef.current = null;
    }, 3000);
  }, []);

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    };
  }, []);

  // Accessible Escape-key close & focus management for the How to Play dialog
  useEffect(() => {
    if (!isHelpOpen) return;
    const focusTimer = setTimeout(() => helpCloseRef.current?.focus(), 0);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        setIsHelpOpen(false);
        helpTriggerRef.current?.focus();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => {
      clearTimeout(focusTimer);
      window.removeEventListener('keydown', onKeyDown);
    };
  }, [isHelpOpen]);

  const closeHelpModal = useCallback(() => {
    setIsHelpOpen(false);
    helpTriggerRef.current?.focus();
  }, []);

  const startNewPuzzle = useCallback(
    (difficulty: WordGuessingDifficultyId, excludePrevious = true) => {
      playReset();
      sessionCounterRef.current += 1;
      recordedOutcomeRef.current = false;
      isSubmittingRef.current = false;
      setIsNewBest(false);
      setIsResultModalOpen(false);
      setNoticeMessage(null);
      setSelectedDifficulty(difficulty);
      setGameState((prev) =>
        createInitialWordGuessingState({
          difficulty,
          secretWord:
            !excludePrevious &&
            initialSecretWord &&
            initialSecretWord.length === getWordGuessingConfig(difficulty).wordLength
              ? initialSecretWord
              : undefined,
          excludeWord: excludePrevious && prev.difficulty === difficulty ? prev.secretWord : null,
        })
      );
      setPhase('playing');
    },
    [playReset, initialSecretWord]
  );

  // Record completion once when puzzle ends (local stats + private single-player record)
  useEffect(() => {
    if (phase !== 'playing' || gameState.outcome === 'playing' || recordedOutcomeRef.current) {
      return;
    }
    recordedOutcomeRef.current = true;

    const won = gameState.outcome === 'won';
    const attemptsUsed = gameState.guesses.length;
    const durationSeconds = Math.max(
      1,
      Math.round((Date.now() - gameState.startedAtMs) / 1000)
    );

    if (won) {
      playWin();
    } else {
      playDraw();
    }

    const { stats: updatedStats, isNewBest: beatBest } = saveLocalWordGuessingResult({
      difficulty: gameState.difficulty,
      won,
      attemptsUsed,
    });
    setLocalStats(updatedStats);
    setIsNewBest(beatBest);

    if (isSignedInAccount && uid) {
      const completedAt = Date.now();
      const sessionId = `sp_wg_${completedAt}_${sessionCounterRef.current}`;
      void recordPrivateSinglePlayerCompletion(uid, {
        resultId: buildGameResultId({
          gameId: 'word-guessing',
          mode: 'single-player',
          sessionId,
          playerUid: uid,
        }),
        gameId: 'word-guessing',
        sessionId,
        playerUid: uid,
        completedAt,
        mode: 'single-player',
        outcome: won ? 'win' : 'loss',
        score: won ? Math.max(10, (gameState.maxAttempts - attemptsUsed + 1) * 20) : 0,
        durationSeconds,
        validated: true,
        metrics: {
          attempts: attemptsUsed,
          difficulty: gameState.difficulty,
        },
      });
    }

    const modalTimer = setTimeout(() => {
      setIsResultModalOpen(true);
    }, 350);
    return () => clearTimeout(modalTimer);
  }, [
    phase,
    gameState.outcome,
    gameState.guesses.length,
    gameState.startedAtMs,
    gameState.difficulty,
    gameState.maxAttempts,
    isSignedInAccount,
    uid,
    playWin,
    playDraw,
  ]);

  const handleLetterInput = useCallback(
    (letter: string) => {
      if (phase !== 'playing' || gameState.outcome !== 'playing' || isSubmittingRef.current) return;
      playFlip();
      setGameState((prev) => appendLetterToInput(prev, letter));
    },
    [phase, gameState.outcome, playFlip]
  );

  const handleBackspace = useCallback(() => {
    if (phase !== 'playing' || gameState.outcome !== 'playing' || isSubmittingRef.current) return;
    playClick();
    setGameState((prev) => removeLetterFromInput(prev));
  }, [phase, gameState.outcome, playClick]);

  const handleSubmitGuess = useCallback(() => {
    if (phase !== 'playing' || gameState.outcome !== 'playing' || isSubmittingRef.current) return;
    isSubmittingRef.current = true;
    try {
      const { nextState, validation } = submitWordGuess(gameState);
      if (!validation.valid) {
        playMismatch();
        showNotice(validation.message ?? 'Invalid guess.');
        return;
      }

      setNoticeMessage(null);
      if (nextState.outcome === 'playing') {
        playMatch();
      }
      setGameState(nextState);
    } finally {
      isSubmittingRef.current = false;
    }
  }, [phase, gameState, playMatch, playMismatch, showNotice]);

  // Physical keyboard support (desktop) — ignores unrelated form fields & modifiers
  useEffect(() => {
    if (phase !== 'playing' || gameState.outcome !== 'playing' || isHelpOpen) return;

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }

      if (e.key === 'Enter') {
        e.preventDefault();
        handleSubmitGuess();
      } else if (e.key === 'Backspace') {
        e.preventDefault();
        handleBackspace();
      } else if (/^[a-zA-Z]$/.test(e.key)) {
        e.preventDefault();
        handleLetterInput(e.key.toUpperCase());
      }
    };

    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [phase, gameState.outcome, isHelpOpen, handleSubmitGuess, handleBackspace, handleLetterInput]);

  const keyboardStates = useMemo(
    () => computeKeyboardLetterStates(gameState.guesses),
    [gameState.guesses]
  );

  const activeConfig = getWordGuessingConfig(
    phase === 'setup' ? selectedDifficulty : gameState.difficulty
  );
  const attemptsUsed = gameState.guesses.length;
  const attemptsRemaining = Math.max(0, gameState.maxAttempts - attemptsUsed);
  const winRate =
    localStats.gamesPlayed > 0
      ? Math.round((localStats.wins / localStats.gamesPlayed) * 100)
      : 0;
  const tileSize = getTileSizeCss(gameState.wordLength);

  return (
    <div
      className="max-w-3xl mx-auto px-2.5 sm:px-5 py-2 sm:py-3"
      data-testid="word-guessing-root"
    >
      {gameState.outcome === 'won' && <WinCelebration winner="X" isDraw={false} />}

      {phase === 'setup' ? (
        /* COMPACT READY / DIFFICULTY SELECTION SCREEN */
        <div className="space-y-3 sm:space-y-4">
          {/* Compact Setup Header */}
          <div className="flex items-center justify-between gap-2">
            <button
              type="button"
              onClick={() => {
                playClick();
                onBackToHome();
              }}
              data-testid="wg-back-btn"
              className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-xl bg-[#292342] hover:bg-[#322B50] border border-[#3D345F] hover:border-[#56E0CB] text-xs font-semibold text-[#FFF0D7] hover:text-[#56E0CB] transition-colors cursor-pointer"
            >
              <ArrowLeft className="w-3.5 h-3.5 shrink-0" />
              <span>Back to Arcade</span>
            </button>

            <div className="flex items-center gap-2">
              <span className="font-pixel text-[9px] text-[#56E0CB] uppercase tracking-wider">
                CARTRIDGE #04
              </span>
              <button
                ref={helpTriggerRef}
                type="button"
                onClick={() => {
                  playClick();
                  setIsHelpOpen(true);
                }}
                aria-label="How to Play"
                title="How to Play"
                data-testid="wg-help-btn"
                className="inline-flex items-center justify-center w-8 h-8 rounded-lg bg-[#201A36] hover:bg-[#292342] border border-[#3D345F] hover:border-[#56E0CB] text-[#56E0CB] transition-colors cursor-pointer"
              >
                <Info className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>
          </div>

          <div
            className="max-w-2xl mx-auto p-4 sm:p-5 rounded-2xl bg-[#201A36] border-2 border-[#3D345F] space-y-4"
            data-testid="wg-setup-panel"
          >
            <div className="text-center space-y-1">
              <h1 className="font-pixel text-base sm:text-xl text-[#FFF0D7] tracking-tight">
                WORD GUESSING
              </h1>
              <p className="text-xs sm:text-sm text-[#FFF0D7]/80 max-w-md mx-auto">
                Crack the mystery word one attempt at a time using colour-coded arcade clues.
              </p>
            </div>

            {/* Compact Difficulty Selector */}
            <div className="space-y-2">
              <div className="flex items-center justify-between gap-2">
                <span className="font-pixel text-[9px] text-[#56E0CB] uppercase">
                  SELECT DIFFICULTY
                </span>
                <span className="text-[11px] text-[#FFF0D7]/65">
                  <strong className="text-[#FFC66D]">
                    {activeConfig.name} · {activeConfig.wordLength} Letters
                  </strong>
                </span>
              </div>

              <div
                className="grid grid-cols-1 sm:grid-cols-3 gap-2"
                role="radiogroup"
                aria-label="Word Guessing difficulty"
              >
                {WORD_GUESSING_DIFFICULTY_ORDER.map((diffId) => {
                  const cfg = WORD_GUESSING_DIFFICULTIES[diffId];
                  const isSelected = selectedDifficulty === diffId;
                  return (
                    <button
                      key={diffId}
                      type="button"
                      role="radio"
                      aria-checked={isSelected}
                      data-testid={`wg-difficulty-${diffId}`}
                      onClick={() => {
                        playClick();
                        setSelectedDifficulty(diffId);
                      }}
                      className={`p-3 rounded-xl border-2 text-left transition-all cursor-pointer flex flex-col justify-between gap-1.5 ${
                        isSelected
                          ? 'bg-[#292342] border-[#56E0CB] retro-box-teal'
                          : 'bg-[#171329] border-[#3D345F] hover:border-[#56E0CB]/55'
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1.5">
                        <span
                          className="font-pixel text-[10px] uppercase"
                          style={{ color: cfg.accentColor }}
                        >
                          {cfg.name}
                        </span>
                        <span className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-[#201A36] border border-[#3D345F] text-[#FFF0D7]/80">
                          {cfg.descriptor}
                        </span>
                      </div>
                      <p className="text-xs font-bold text-[#FFF0D7]">
                        {cfg.wordLength} Letters · {cfg.maxAttempts} Attempts
                      </p>
                      <p className="text-[11px] text-[#FFF0D7]/70 leading-snug">
                        {cfg.description}
                      </p>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Personal Stats Strip */}
            {localStats.gamesPlayed > 0 && (
              <div
                className="p-2.5 rounded-xl bg-[#171329] border border-[#3D345F] grid grid-cols-4 gap-2 text-center text-xs"
                data-testid="wg-local-stats"
              >
                <div>
                  <p className="text-[10px] text-[#FFF0D7]/60 uppercase">Played</p>
                  <p className="font-bold text-[#FFF0D7]">{localStats.gamesPlayed}</p>
                </div>
                <div>
                  <p className="text-[10px] text-[#FFF0D7]/60 uppercase">Win Rate</p>
                  <p className="font-bold text-[#56E0CB]">{winRate}%</p>
                </div>
                <div>
                  <p className="text-[10px] text-[#FFF0D7]/60 uppercase">Best</p>
                  <p className="font-bold text-[#FFC66D]">
                    {localStats.bestAttempts !== null ? `${localStats.bestAttempts} tries` : '—'}
                  </p>
                </div>
                <div>
                  <p className="text-[10px] text-[#FFF0D7]/60 uppercase">Streak</p>
                  <p className="font-bold text-[#FF776E]">{localStats.currentStreak}</p>
                </div>
              </div>
            )}

            {/* Start CTA */}
            <button
              type="button"
              onClick={() => startNewPuzzle(selectedDifficulty, false)}
              data-testid="wg-start-btn"
              className="w-full py-3 rounded-xl bg-[#56E0CB] hover:bg-[#6eead8] text-[#171329] font-pixel text-xs uppercase flex items-center justify-center gap-2 cursor-pointer retro-btn retro-box-teal"
            >
              <Play className="w-4 h-4 fill-current shrink-0" />
              <span>
                Start {activeConfig.name} ({activeConfig.wordLength} Letters)
              </span>
            </button>
          </div>
        </div>
      ) : (
        /* COMPACT VIEWPORT-OPTIMIZED ACTIVE GAMEPLAY SCREEN */
        <div className="space-y-2 sm:space-y-2.5" data-testid="wg-active-game">
          {/* Unified Single-Row Compact Game Header (minimizes vertical height on 1366x768) */}
          <div className="max-w-2xl mx-auto flex flex-wrap items-center justify-between gap-1.5 bg-[#201A36] border border-[#3D345F] rounded-xl px-2.5 py-1.5 text-xs">
            <div className="flex items-center gap-1.5 sm:gap-2 min-w-0">
              <button
                type="button"
                onClick={() => {
                  playClick();
                  onBackToHome();
                }}
                aria-label="Back to Arcade"
                title="Back to Arcade"
                data-testid="wg-back-btn"
                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-[#292342] hover:bg-[#322B50] border border-[#3D345F] hover:border-[#56E0CB] text-[11px] font-semibold text-[#FFF0D7] hover:text-[#56E0CB] transition-colors cursor-pointer shrink-0"
              >
                <ArrowLeft className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span className="hidden sm:inline">Arcade</span>
              </button>

              <span className="font-pixel text-[9px] sm:text-[10px] text-[#FFF0D7] hidden md:inline whitespace-nowrap">
                WORD GUESSING
              </span>

              <span
                className="font-pixel text-[8px] sm:text-[9px] uppercase px-2 py-1 rounded-md bg-[#171329] border border-[#3D345F] whitespace-nowrap"
                style={{ color: activeConfig.accentColor }}
                data-testid="wg-active-difficulty-badge"
              >
                {activeConfig.name} · {gameState.wordLength}L
              </span>

              <span
                className="text-[#FFF0D7]/80 font-mono text-[11px] whitespace-nowrap"
                data-testid="wg-attempts-counter"
              >
                <strong className="text-[#56E0CB]">{attemptsUsed}</strong>/{gameState.maxAttempts}
                <span className="hidden xs:inline sm:inline text-[#FFC66D]">
                  {' '}· {attemptsRemaining} left
                </span>
              </span>
            </div>

            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={() => {
                  playClick();
                  setPhase('setup');
                }}
                title="Change difficulty"
                data-testid="wg-change-level-btn"
                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-[#171329] hover:bg-[#292342] border border-[#3D345F] text-[11px] font-semibold text-[#FFF0D7]/85 hover:text-[#56E0CB] cursor-pointer"
              >
                <SlidersHorizontal className="w-3.5 h-3.5 text-[#56E0CB]" aria-hidden="true" />
                <span className="hidden sm:inline">Level</span>
              </button>

              <button
                type="button"
                onClick={() => startNewPuzzle(gameState.difficulty, true)}
                title="New puzzle"
                data-testid="wg-restart-btn"
                className="inline-flex items-center gap-1 px-2 py-1 rounded-lg bg-[#292342] hover:bg-[#322B50] border border-[#3D345F] text-[11px] font-semibold text-[#FFC66D] cursor-pointer"
              >
                <RotateCcw className="w-3.5 h-3.5" aria-hidden="true" />
                <span className="hidden sm:inline">Restart</span>
              </button>

              <button
                ref={helpTriggerRef}
                type="button"
                onClick={() => {
                  playClick();
                  setIsHelpOpen(true);
                }}
                aria-label="How to Play"
                title="How to Play"
                data-testid="wg-help-btn"
                className="inline-flex items-center justify-center w-8 h-8 rounded-lg bg-[#171329] hover:bg-[#292342] border border-[#3D345F] hover:border-[#56E0CB] text-[#56E0CB] transition-colors cursor-pointer"
              >
                <Info className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>
          </div>

          {/* Core Play Area: Stacked vertically on desktop/portrait, adapts side-by-side in short mobile landscape */}
          <div className="relative flex flex-col items-center justify-center gap-2 sm:gap-2.5 [@media(orientation:landscape)_and_(max-height:520px)]:flex-row [@media(orientation:landscape)_and_(max-height:520px)]:items-center [@media(orientation:landscape)_and_(max-height:520px)]:justify-center [@media(orientation:landscape)_and_(max-height:520px)]:gap-4">
            {/* Non-intrusive floating validation notice (zero permanent vertical whitespace) */}
            {noticeMessage && (
              <div
                role="status"
                aria-live="polite"
                data-testid="wg-validation-notice"
                className="absolute -top-1 left-1/2 -translate-x-1/2 z-20 inline-flex items-center gap-1.5 px-3 py-1 rounded-lg bg-[#292342]/95 border border-[#FF776E] text-[#FFF0D7] text-xs font-medium shadow-lg whitespace-nowrap max-w-[92vw] truncate"
              >
                <AlertCircle className="w-3.5 h-3.5 text-[#FF776E] shrink-0" aria-hidden="true" />
                <span className="truncate">{noticeMessage}</span>
              </div>
            )}

            {/* Dynamic Viewport-Aware Word Guess Grid */}
            <div
              className="flex flex-col items-center gap-1.5 select-none shrink-0"
              role="grid"
              aria-label={`Word Guessing grid: ${gameState.wordLength} letters, ${gameState.maxAttempts} attempts`}
              data-testid="wg-grid"
            >
              {Array.from({ length: gameState.maxAttempts }).map((_, rowIndex) => {
                const submittedRow = gameState.guesses[rowIndex];
                const isCurrentRow =
                  !submittedRow &&
                  rowIndex === gameState.guesses.length &&
                  gameState.outcome === 'playing';
                const rowLetters = submittedRow
                  ? submittedRow.word
                  : isCurrentRow
                  ? gameState.currentInput
                  : '';

                return (
                  <div
                    key={rowIndex}
                    role="row"
                    data-testid={`wg-row-${rowIndex}`}
                    className="grid gap-1.5"
                    style={{
                      gridTemplateColumns: `repeat(${gameState.wordLength}, ${tileSize})`,
                    }}
                  >
                    {Array.from({ length: gameState.wordLength }).map((__, colIndex) => {
                      const char = rowLetters[colIndex] ?? '';
                      const feedback: LetterFeedback | null = submittedRow
                        ? submittedRow.feedback[colIndex]
                        : null;

                      return (
                        <div
                          key={colIndex}
                          role="gridcell"
                          data-testid={`wg-tile-${rowIndex}-${colIndex}`}
                          data-feedback={feedback ?? (char ? 'typing' : 'empty')}
                          aria-label={
                            char
                              ? `Row ${rowIndex + 1}, Letter ${colIndex + 1}: ${char}, ${getFeedbackAriaSuffix(feedback)}`
                              : `Row ${rowIndex + 1}, Letter ${colIndex + 1}: empty`
                          }
                          style={{ height: tileSize }}
                          className={`relative rounded-lg border-2 flex items-center justify-center font-pixel text-sm sm:text-base transition-colors duration-150 ${getTileStyleClasses(
                            feedback,
                            Boolean(char)
                          )}`}
                        >
                          <span>{char}</span>
                          {feedback === 'correct' && (
                            <Check
                              className="w-2.5 h-2.5 absolute top-0.5 right-0.5 opacity-75"
                              aria-hidden="true"
                            />
                          )}
                        </div>
                      );
                    })}
                  </div>
                );
              })}
            </div>

            {/* Right / Bottom Column: Outcome Banner (when finished) + Compact On-Screen Keyboard */}
            <div className="w-full max-w-[460px] flex flex-col items-center gap-2">
              {gameState.outcome !== 'playing' && (
                <div
                  role="status"
                  aria-live="polite"
                  data-testid="wg-outcome-banner"
                  className={`w-full p-3 rounded-xl border-2 text-center space-y-2 ${
                    gameState.outcome === 'won'
                      ? 'bg-[#56E0CB]/12 border-[#56E0CB]'
                      : 'bg-[#FF776E]/12 border-[#FF776E]'
                  }`}
                >
                  <div className="flex items-center justify-center gap-2 font-pixel text-[11px] sm:text-xs">
                    {gameState.outcome === 'won' ? (
                      <>
                        <Trophy className="w-4 h-4 text-[#FFC66D]" aria-hidden="true" />
                        <span className="text-[#56E0CB]">WORD CRACKED!</span>
                        <Sparkles className="w-4 h-4 text-[#FFC66D]" aria-hidden="true" />
                      </>
                    ) : (
                      <span className="text-[#FF776E]">OUT OF ATTEMPTS</span>
                    )}
                  </div>
                  <p className="text-xs text-[#FFF0D7]">
                    Secret word:{' '}
                    <strong
                      className="font-pixel text-xs text-[#FFC66D] tracking-widest"
                      data-testid="wg-revealed-secret"
                    >
                      {gameState.secretWord}
                    </strong>{' '}
                    · {attemptsUsed}/{gameState.maxAttempts} ({activeConfig.name})
                  </p>
                  <div className="flex flex-wrap items-center justify-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => startNewPuzzle(gameState.difficulty, true)}
                      data-testid="wg-play-again-btn"
                      className="px-3.5 py-1.5 rounded-lg bg-[#56E0CB] hover:bg-[#6eead8] text-[#171329] font-bold text-xs cursor-pointer"
                    >
                      Play Again
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        playClick();
                        setPhase('setup');
                      }}
                      className="px-3 py-1.5 rounded-lg bg-[#292342] hover:bg-[#322B50] border border-[#3D345F] text-[#FFC66D] font-semibold text-xs cursor-pointer"
                    >
                      Change Level
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        playClick();
                        onBackToHome();
                      }}
                      className="px-3 py-1.5 rounded-lg bg-[#171329] hover:bg-[#292342] border border-[#3D345F] text-[#FFF0D7]/85 font-semibold text-xs cursor-pointer"
                    >
                      Back to Arcade
                    </button>
                  </div>
                </div>
              )}

              <WordGuessingKeyboard
                letterStates={keyboardStates}
                disabled={gameState.outcome !== 'playing'}
                onLetter={handleLetterInput}
                onEnter={handleSubmitGuess}
                onBackspace={handleBackspace}
              />
            </div>
          </div>
        </div>
      )}

      {/* Accessible How to Play Modal */}
      {isHelpOpen && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="wg-help-title"
          data-testid="wg-help-modal"
          className="fixed inset-0 z-50 flex items-center justify-center p-3 sm:p-4 bg-black/75 backdrop-blur-sm"
          onClick={(e) => {
            if (e.target === e.currentTarget) closeHelpModal();
          }}
        >
          <div className="relative w-full max-w-md max-h-[85dvh] flex flex-col overflow-hidden bg-[#201A36] border-2 border-[#56E0CB] rounded-2xl text-[#FFF0D7] shadow-2xl retro-box-teal">
            {/* Fixed Modal Header (Close button always accessible) */}
            <div className="shrink-0 flex items-center justify-between gap-2 px-5 py-3.5 border-b border-[#3D345F] bg-[#1B1630]">
              <h2 id="wg-help-title" className="font-pixel text-xs sm:text-sm text-[#FFC66D]">
                HOW TO PLAY
              </h2>
              <button
                ref={helpCloseRef}
                type="button"
                onClick={closeHelpModal}
                aria-label="Close How to Play"
                data-testid="wg-help-close-btn"
                className="p-1.5 rounded-lg hover:bg-[#292342] text-[#FFF0D7]/75 hover:text-[#FF776E] cursor-pointer"
              >
                <X className="w-4 h-4" aria-hidden="true" />
              </button>
            </div>

            {/* Scrollable Body with Thin, Muted-Plum Scrollbar */}
            <div className="flex-1 min-h-0 overflow-y-auto modal-subtle-scrollbar px-5 py-3.5 space-y-3.5">
              <p className="text-xs sm:text-sm text-[#FFF0D7]/90 leading-relaxed">
                Crack the secret word one guess at a time!
              </p>

              {/* Quick Steps */}
              <ol className="space-y-1 text-xs text-[#FFF0D7]/80 list-decimal list-inside">
                <li>Choose your difficulty: Rookie, Arcade, or Master.</li>
                <li>Enter a valid word using the on-screen or physical keyboard.</li>
                <li>Submit your guess to reveal colour-coded letter clues.</li>
                <li>Use previous clues to uncover the secret word before attempts run out.</li>
              </ol>

              {/* Colour Clues */}
              <div className="space-y-2 pt-2.5 border-t border-[#3D345F]">
                <h3 className="font-pixel text-[9px] text-[#56E0CB] uppercase">COLOUR CLUES</h3>
                <div className="flex items-center gap-2.5 text-xs">
                  <span
                    data-testid="wg-help-clue-correct"
                    className="w-8 h-8 rounded-lg bg-[#43C96A] text-[#171329] font-pixel text-xs flex items-center justify-center shrink-0"
                  >
                    P
                  </span>
                  <span>
                    <strong className="text-[#43C96A]">Green:</strong> Correct letter in the exact spot.
                  </span>
                </div>
                <div className="flex items-center gap-2.5 text-xs">
                  <span
                    data-testid="wg-help-clue-present"
                    className="w-8 h-8 rounded-lg bg-[#FFC66D] text-[#171329] font-pixel text-xs flex items-center justify-center shrink-0"
                  >
                    I
                  </span>
                  <span>
                    <strong className="text-[#FFC66D]">Amber:</strong> Letter is in the word, in a different spot.
                  </span>
                </div>
                <div className="flex items-center gap-2.5 text-xs">
                  <span
                    data-testid="wg-help-clue-absent"
                    className="w-8 h-8 rounded-lg bg-[#1A1530] border border-[#2E264A] text-[#FFF0D7]/55 font-pixel text-xs flex items-center justify-center shrink-0"
                  >
                    X
                  </span>
                  <span>
                    <strong className="text-[#FFF0D7]/75">Dark Plum:</strong> Letter is not in the secret word.
                  </span>
                </div>
              </div>

              {/* Difficulty Levels */}
              <div className="space-y-1.5 pt-2.5 border-t border-[#3D345F] text-xs">
                <h3 className="font-pixel text-[9px] text-[#FFC66D] uppercase">DIFFICULTY LEVELS</h3>
                <p className="text-[#FFF0D7]/80">
                  <strong className="text-[#56E0CB]">Rookie:</strong> 4-letter word — a gentler introduction.
                </p>
                <p className="text-[#FFF0D7]/80">
                  <strong className="text-[#FFC66D]">Arcade:</strong> 5-letter word — the classic challenge.
                </p>
                <p className="text-[#FFF0D7]/80">
                  <strong className="text-[#FF776E]">Master:</strong> 6-letter word — a tougher vocabulary test.
                </p>
              </div>

              {/* Key Rules */}
              <ul className="space-y-1 pt-2.5 border-t border-[#3D345F] text-[11px] text-[#FFF0D7]/75 list-disc list-inside pb-1">
                <li>Invalid or duplicate words do not consume attempts.</li>
                <li>Letters may appear more than once — clues account for exact letter counts.</li>
                <li>You win by guessing the full secret word; the game ends when solved or attempts run out.</li>
              </ul>
            </div>

            {/* Fixed Modal Footer */}
            <div className="shrink-0 px-5 py-3 border-t border-[#3D345F] bg-[#1B1630]">
              <button
                type="button"
                onClick={closeHelpModal}
                className="w-full py-2.5 rounded-xl bg-[#56E0CB] hover:bg-[#6eead8] text-[#171329] font-bold text-xs cursor-pointer"
              >
                Got It
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Victory / Loss Celebration Modal */}
      <VictoryCelebrationModal
        isOpen={isResultModalOpen && gameState.outcome !== 'playing'}
        variant={gameState.outcome === 'won' ? 'win' : 'loss'}
        onClose={() => setIsResultModalOpen(false)}
        onPlayAgain={() => startNewPuzzle(gameState.difficulty, true)}
        onChangeSettings={() => {
          setIsResultModalOpen(false);
          setPhase('setup');
        }}
        changeSettingsLabel="Change Level"
        onBackToArcade={() => {
          setIsResultModalOpen(false);
          onBackToHome();
        }}
        gameTitle={`WORD GUESSING · ${activeConfig.name.toUpperCase()}`}
        headline={
          gameState.outcome === 'won'
            ? isNewBest
              ? 'NEW BEST SOLVE!'
              : 'WORD CRACKED!'
            : 'OUT OF ATTEMPTS!'
        }
        subheadline={
          gameState.outcome === 'won'
            ? `You uncovered "${gameState.secretWord}" in ${attemptsUsed} of ${gameState.maxAttempts} attempts!`
            : `The secret word was "${gameState.secretWord}". Ready for another round?`
        }
        isNewRecord={gameState.outcome === 'won' && isNewBest}
        stats={[
          { label: 'SECRET WORD', value: gameState.secretWord, accent: '#FFC66D' },
          { label: 'ATTEMPTS', value: `${attemptsUsed} / ${gameState.maxAttempts}`, accent: '#56E0CB' },
          { label: 'LEVEL', value: activeConfig.name, accent: activeConfig.accentColor },
        ]}
      />
    </div>
  );
};

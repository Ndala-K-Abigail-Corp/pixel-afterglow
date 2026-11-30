// @vitest-environment jsdom
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import { AudioProvider } from '../context/AudioContext';
import {
  ACCEPTED_WORD_DICTIONARIES,
  SECRET_WORD_POOLS,
} from '../data/wordGuessingWords';
import {
  DEFAULT_WORD_GUESSING_DIFFICULTY,
  WORD_GUESSING_DIFFICULTIES,
  appendLetterToInput,
  computeKeyboardLetterStates,
  createInitialWordGuessingState,
  evaluateWordGuess,
  isAcceptedWord,
  pickSecretWord,
  removeLetterFromInput,
  submitWordGuess,
  validateWordGuess,
} from './wordGuessing';
import { WordGuessingGame } from '../components/game/WordGuessingGame';
import {
  applySinglePlayerResultToPrivateRecords,
  createEmptyMultiplayerGameStats,
  createEmptyPrivateSinglePlayerRecords,
} from './gameHistory';
import { evaluatePlayerAchievements } from './achievements';
import { createEmptyProgression } from './arcadeProgression';
import { GAMES_CATALOG } from '../data/games';

vi.mock('../lib/firebase', () => ({
  isFirebaseConfigured: vi.fn(() => false),
  getFirestoreDb: vi.fn(() => null),
  getFirebaseAuth: vi.fn(() => null),
}));

describe('Word Guessing — Word Pools, Evaluation, Validation & Difficulty Engine', () => {
  it('validates all curated secret pools and dictionaries for Rookie (4L), Arcade (5L), and Master (6L)', () => {
    expect(DEFAULT_WORD_GUESSING_DIFFICULTY).toBe('arcade');
    expect(WORD_GUESSING_DIFFICULTIES.rookie.wordLength).toBe(4);
    expect(WORD_GUESSING_DIFFICULTIES.arcade.wordLength).toBe(5);
    expect(WORD_GUESSING_DIFFICULTIES.master.wordLength).toBe(6);

    for (const diff of ['rookie', 'arcade', 'master'] as const) {
      const expectedLen = WORD_GUESSING_DIFFICULTIES[diff].wordLength;
      const pool = SECRET_WORD_POOLS[diff];
      expect(pool.length).toBeGreaterThanOrEqual(80);
      expect(new Set(pool).size).toBe(pool.length);
      for (const word of pool) {
        expect(word.length).toBe(expectedLen);
        expect(/^[A-Z]+$/.test(word)).toBe(true);
        expect(ACCEPTED_WORD_DICTIONARIES[diff].has(word)).toBe(true);
      }
      // Dictionary accepts additional valid words beyond the secret pool
      expect(ACCEPTED_WORD_DICTIONARIES[diff].size).toBeGreaterThan(pool.length);
    }

    // Word Guessing cartridge is now playable in GAMES_CATALOG
    const wgEntry = GAMES_CATALOG.find((g) => g.id === 'word-guessing');
    expect(wgEntry?.status).toBe('playable');
  });

  it('evaluates guesses accurately in two passes, including repeated letters and mixed case', () => {
    // All correct (mixed case)
    expect(evaluateWordGuess('pixel', 'PIXEL')).toEqual([
      'correct',
      'correct',
      'correct',
      'correct',
      'correct',
    ]);

    // No letters correct
    expect(evaluateWordGuess('JUMBO', 'CRISP')).toEqual([
      'absent',
      'absent',
      'absent',
      'absent',
      'absent',
    ]);

    // Repeated letter in guess when secret has only one E at the end:
    // Secret: CRANE (one E at index 4), Guess: EERIE (E at 0, 1, 4)
    // Pass 1 marks index 4 'correct' -> 0 remaining E's -> index 0 and 1 MUST be 'absent'
    expect(evaluateWordGuess('EERIE', 'CRANE')).toEqual([
      'absent',
      'absent',
      'present',
      'absent',
      'correct',
    ]);

    // Secret: APPLE (two P's at 1,2; one L at 3), Guess: PUPPY (three P's at 0,2,3)
    // Pass 1: index 2 is 'correct' (consumes 1 P, leaving 1 P).
    // Pass 2: index 0 gets 'present' (consumes last P), index 3 gets 'absent'!
    expect(evaluateWordGuess('PUPPY', 'APPLE')).toEqual([
      'present',
      'absent',
      'correct',
      'absent',
      'absent',
    ]);

    // 4-letter and 6-letter evaluations
    expect(evaluateWordGuess('GAME', 'GOLD')).toEqual(['correct', 'absent', 'absent', 'absent']);
    expect(evaluateWordGuess('ARCADE', 'ASTRAL')).toEqual([
      'correct',
      'present',
      'absent',
      'present',
      'absent',
      'absent',
    ]);
  });

  it('validates empty, wrong-length, invalid dictionary, and duplicate guesses without consuming attempts', () => {
    const state = createInitialWordGuessingState({
      difficulty: 'arcade',
      secretWord: 'PIXEL',
    });

    expect(validateWordGuess('', state).reason).toBe('empty');
    expect(validateWordGuess('PIX', state).reason).toBe('wrong-length');
    expect(validateWordGuess('ZZZZZ', state).reason).toBe('not-in-dictionary');
    expect(isAcceptedWord('arcade', 'about')).toBe(true);

    // Invalid guess does not consume attempt
    const invalidRes = submitWordGuess(state, 'ZZZZZ');
    expect(invalidRes.validation.valid).toBe(false);
    expect(invalidRes.nextState.guesses).toHaveLength(0);

    // Valid guess consumes 1 attempt
    const first = submitWordGuess(state, 'APPLE');
    expect(first.validation.valid).toBe(true);
    expect(first.nextState.guesses).toHaveLength(1);

    // Duplicate guess is rejected and does not consume attempt
    const dup = submitWordGuess(first.nextState, 'APPLE');
    expect(dup.validation.valid).toBe(false);
    expect(dup.validation.reason).toBe('duplicate-guess');
    expect(dup.nextState.guesses).toHaveLength(1);
  });

  it('maintains keyboard letter precedence (correct > present > absent) and avoids repeating secret on restart', () => {
    const rows = [
      { word: 'FLAME', feedback: evaluateWordGuess('FLAME', 'PIXEL') }, // L: present, E: present
      { word: 'PIXEL', feedback: evaluateWordGuess('PIXEL', 'PIXEL') }, // P,I,X,E,L: correct
      { word: 'EERIE', feedback: evaluateWordGuess('EERIE', 'PIXEL') }, // E has absent occurrences, must NOT downgrade 'correct'
    ];
    const kb = computeKeyboardLetterStates(rows);
    expect(kb.E).toBe('correct');
    expect(kb.L).toBe('correct');
    expect(kb.F).toBe('absent');

    // Picking a new secret avoids previous word
    for (let i = 0; i < 20; i++) {
      expect(pickSecretWord('rookie', 'GAME')).not.toBe('GAME');
    }

    // Input helpers respect length and game over
    let s = createInitialWordGuessingState({ difficulty: 'rookie', secretWord: 'GAME' });
    s = appendLetterToInput(s, 'g');
    s = appendLetterToInput(s, 'a');
    s = removeLetterFromInput(s);
    expect(s.currentInput).toBe('G');
  });
});

describe('Word Guessing — Interactive UI, Keyboard, Achievements & Private Stats', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  afterEach(() => {
    cleanup();
  });

  it('supports difficulty selection, on-screen + physical keyboard input, validation notice, victory, restart, and exit', () => {
    const onBack = vi.fn();
    render(
      <AudioProvider>
        <WordGuessingGame onBackToHome={onBack} initialSecretWord="PIXEL" />
      </AudioProvider>
    );

    // Setup panel defaults to Arcade (5 letters)
    expect(screen.getByTestId('wg-setup-panel')).toBeTruthy();
    expect(screen.getByTestId('wg-difficulty-arcade').getAttribute('aria-checked')).toBe('true');

    // Start Arcade puzzle
    fireEvent.click(screen.getByTestId('wg-start-btn'));
    expect(screen.getByTestId('wg-active-game')).toBeTruthy();
    expect(screen.getByTestId('wg-active-difficulty-badge').textContent).toContain('Arcade');

    // Submitting empty guess shows non-intrusive notice and keeps attempts at 0
    fireEvent.click(screen.getByTestId('wg-key-ENTER'));
    expect(screen.getByTestId('wg-validation-notice')).toBeTruthy();
    expect(screen.getByTestId('wg-attempts-counter').textContent).toContain('0/6');

    // Type valid guess "APPLE" via on-screen keyboard + Backspace test
    fireEvent.click(screen.getByTestId('wg-key-A'));
    fireEvent.click(screen.getByTestId('wg-key-Z'));
    fireEvent.click(screen.getByTestId('wg-key-BACKSPACE'));
    fireEvent.click(screen.getByTestId('wg-key-P'));
    fireEvent.click(screen.getByTestId('wg-key-P'));
    fireEvent.click(screen.getByTestId('wg-key-L'));
    fireEvent.click(screen.getByTestId('wg-key-E'));
    fireEvent.click(screen.getByTestId('wg-key-ENTER'));
    expect(screen.getByTestId('wg-attempts-counter').textContent).toContain('1/6');

    // Type winning word "PIXEL" via physical keyboard
    for (const ch of ['p', 'i', 'x', 'e', 'l']) {
      fireEvent.keyDown(window, { key: ch });
    }
    fireEvent.keyDown(window, { key: 'Enter' });

    expect(screen.getByTestId('wg-outcome-banner')).toBeTruthy();
    expect(screen.getByTestId('wg-revealed-secret').textContent).toBe('PIXEL');
    expect(screen.getByTestId('wg-key-P').getAttribute('data-key-state')).toBe('correct');
    expect(screen.getByTestId('wg-key-P').className).toContain('bg-[#43C96A]');
    expect(screen.getByTestId('wg-tile-1-0').className).toContain('bg-[#43C96A]');

    // Help modal opens via accessible "How to Play" info button & closes on Escape or button click
    const helpBtn = screen.getByTestId('wg-help-btn');
    expect(helpBtn.getAttribute('aria-label')).toBe('How to Play');
    expect(helpBtn.getAttribute('title')).toBe('How to Play');
    fireEvent.click(helpBtn);
    const helpModal = screen.getByTestId('wg-help-modal');
    expect(helpModal.textContent).toContain('COLOUR CLUES');
    expect(helpModal.textContent).toContain('Green:');
    expect(screen.getByTestId('wg-help-clue-correct').className).toContain('bg-[#43C96A]');
    expect(helpModal.textContent).toContain('DIFFICULTY LEVELS');
    expect(helpModal.textContent).toContain('appear more than once');
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.queryByTestId('wg-help-modal')).toBeNull();

    // Change level to Master (6 letters) resets grid to 6 tiles per row
    fireEvent.click(screen.getByTestId('wg-change-level-btn'));
    fireEvent.click(screen.getByTestId('wg-difficulty-master'));
    fireEvent.click(screen.getByTestId('wg-start-btn'));
    expect(screen.getByTestId('wg-tile-0-5')).toBeTruthy();

    // Back to Arcade invokes callback
    fireEvent.click(screen.getByTestId('wg-back-btn'));
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it('reveals secret word on loss and blocks further keyboard input after game over', () => {
    render(
      <AudioProvider>
        <WordGuessingGame onBackToHome={vi.fn()} initialSecretWord="PIXEL" />
      </AudioProvider>
    );

    fireEvent.click(screen.getByTestId('wg-start-btn'));
    const wrongWords = ['AMBER', 'APPLE', 'ARENA', 'ARROW', 'ATLAS', 'AUDIO'];
    for (const word of wrongWords) {
      for (const ch of word) {
        fireEvent.keyDown(window, { key: ch });
      }
      fireEvent.keyDown(window, { key: 'Enter' });
    }

    expect(screen.getByTestId('wg-outcome-banner').textContent).toContain('OUT OF ATTEMPTS');
    expect(screen.getByTestId('wg-revealed-secret').textContent).toBe('PIXEL');
    expect((screen.getByTestId('wg-key-A') as HTMLButtonElement).disabled).toBe(true);
  });

  it('records private single-player Word Guessing stats and unlocks Word Guessing achievements without touching multiplayer leaderboards', () => {
    const emptyRecords = createEmptyPrivateSinglePlayerRecords('uid-wg');
    const { records, isPersonalBest } = applySinglePlayerResultToPrivateRecords(emptyRecords, {
      resultId: 'word-guessing_single-player_s1_uid-wg',
      gameId: 'word-guessing',
      sessionId: 's1',
      playerUid: 'uid-wg',
      completedAt: Date.now(),
      mode: 'single-player',
      outcome: 'win',
      score: 100,
      durationSeconds: 25,
      validated: true,
      metrics: { attempts: 2, difficulty: 'arcade' },
    });

    expect(isPersonalBest).toBe(true);
    expect(records.wordGuessing?.wins).toBe(1);
    expect(records.wordGuessing?.bestAttempts).toBe(2);
    expect(records.wordGuessing?.difficultiesCompleted).toContain('arcade');

    const evaluated = evaluatePlayerAchievements({
      hasCompletedProfile: true,
      persistentRoomsCreated: 0,
      progression: createEmptyProgression('uid-wg'),
      multiplayerStats: {
        'memory-match': createEmptyMultiplayerGameStats(),
        'tic-tac-toe': createEmptyMultiplayerGameStats(),
        snake: createEmptyMultiplayerGameStats(),
      },
      privateRecords: records,
    });

    const unlockedIds = new Set(evaluated.filter((a) => a.unlocked).map((a) => a.definition.id));
    expect(unlockedIds.has('wg-first-word')).toBe(true);
    expect(unlockedIds.has('wg-arcade-solver')).toBe(true);
    expect(unlockedIds.has('wg-sharp-mind')).toBe(true);
    expect(unlockedIds.has('wg-perfect-guess')).toBe(true);
    expect(unlockedIds.has('wg-mastermind')).toBe(false);
  });
});

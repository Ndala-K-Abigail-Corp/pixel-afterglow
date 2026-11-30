/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  ACCEPTED_WORD_DICTIONARIES,
  SECRET_WORD_POOLS,
  type WordGuessingDifficultyId,
} from '../data/wordGuessingWords';

export type { WordGuessingDifficultyId };

export type LetterFeedback = 'correct' | 'present' | 'absent';
export type WordGuessingOutcome = 'playing' | 'won' | 'lost';

export interface WordGuessingDifficultyConfig {
  id: WordGuessingDifficultyId;
  name: string;
  descriptor: string;
  wordLength: number;
  maxAttempts: number;
  description: string;
  accentColor: string;
}

/**
 * Single source of truth for Word Guessing difficulty levels, word lengths, and attempt limits.
 */
export const WORD_GUESSING_DIFFICULTIES: Readonly<
  Record<WordGuessingDifficultyId, WordGuessingDifficultyConfig>
> = {
  rookie: {
    id: 'rookie',
    name: 'Rookie',
    descriptor: 'Easy',
    wordLength: 4,
    maxAttempts: 6,
    description: 'Accessible 4-letter words with 6 attempts — great for warming up.',
    accentColor: '#56E0CB',
  },
  arcade: {
    id: 'arcade',
    name: 'Arcade',
    descriptor: 'Medium',
    wordLength: 5,
    maxAttempts: 6,
    description: 'The classic 5-letter retro puzzle challenge with 6 attempts.',
    accentColor: '#FFC66D',
  },
  master: {
    id: 'master',
    name: 'Master',
    descriptor: 'Hard',
    wordLength: 6,
    maxAttempts: 6,
    description: 'Challenging 6-letter vocabulary requiring sharp deduction.',
    accentColor: '#FF776E',
  },
};

export const DEFAULT_WORD_GUESSING_DIFFICULTY: WordGuessingDifficultyId = 'arcade';

export const WORD_GUESSING_DIFFICULTY_ORDER: readonly WordGuessingDifficultyId[] = [
  'rookie',
  'arcade',
  'master',
];

export interface EvaluatedGuessRow {
  word: string;
  feedback: LetterFeedback[];
}

export interface WordGuessingState {
  difficulty: WordGuessingDifficultyId;
  wordLength: number;
  maxAttempts: number;
  secretWord: string;
  guesses: EvaluatedGuessRow[];
  currentInput: string;
  outcome: WordGuessingOutcome;
  startedAtMs: number;
}

export interface GuessValidationResult {
  valid: boolean;
  normalized: string;
  reason?: 'game-over' | 'empty' | 'wrong-length' | 'not-in-dictionary' | 'duplicate-guess';
  message?: string;
}

export interface LocalWordGuessingStats {
  gamesPlayed: number;
  wins: number;
  losses: number;
  currentStreak: number;
  bestStreak: number;
  bestAttempts: number | null;
  completedByDifficulty: Record<WordGuessingDifficultyId, number>;
}

const LOCAL_WORD_GUESSING_STATS_KEY = 'pixel_afterglow_word_guessing_stats_v1';

export function getWordGuessingConfig(
  difficulty: WordGuessingDifficultyId
): WordGuessingDifficultyConfig {
  return WORD_GUESSING_DIFFICULTIES[difficulty];
}

/**
 * Normalizes a word or partial input consistently: trims whitespace, keeps ASCII letters, uppercases.
 */
export function normalizeWordInput(raw: string): string {
  return raw.trim().toUpperCase().replace(/[^A-Z]/g, '');
}

/**
 * Checks whether a normalized word is accepted in the dictionary for the given difficulty.
 */
export function isAcceptedWord(
  difficulty: WordGuessingDifficultyId,
  rawWord: string
): boolean {
  const normalized = normalizeWordInput(rawWord);
  const expectedLength = WORD_GUESSING_DIFFICULTIES[difficulty].wordLength;
  if (normalized.length !== expectedLength) return false;
  return ACCEPTED_WORD_DICTIONARIES[difficulty].has(normalized);
}

/**
 * Selects a random secret word from the difficulty's curated pool, avoiding repeating
 * `excludeWord` whenever multiple candidates exist.
 */
export function pickSecretWord(
  difficulty: WordGuessingDifficultyId,
  excludeWord?: string | null,
  randomFn: () => number = Math.random
): string {
  const pool = SECRET_WORD_POOLS[difficulty];
  const excluded = excludeWord ? normalizeWordInput(excludeWord) : null;
  const candidates =
    excluded && pool.length > 1 ? pool.filter((w) => w !== excluded) : pool;
  const idx = Math.min(
    candidates.length - 1,
    Math.max(0, Math.floor(randomFn() * candidates.length))
  );
  return candidates[idx];
}

/**
 * Creates a fresh puzzle state for the given difficulty.
 */
export function createInitialWordGuessingState(params: {
  difficulty?: WordGuessingDifficultyId;
  secretWord?: string;
  excludeWord?: string | null;
  randomFn?: () => number;
  nowMs?: number;
} = {}): WordGuessingState {
  const difficulty = params.difficulty ?? DEFAULT_WORD_GUESSING_DIFFICULTY;
  const config = getWordGuessingConfig(difficulty);
  const secretWord = params.secretWord
    ? normalizeWordInput(params.secretWord)
    : pickSecretWord(difficulty, params.excludeWord, params.randomFn);

  if (secretWord.length !== config.wordLength) {
    throw new Error(
      `Secret word "${secretWord}" does not match ${config.name} length (${config.wordLength}).`
    );
  }

  return {
    difficulty,
    wordLength: config.wordLength,
    maxAttempts: config.maxAttempts,
    secretWord,
    guesses: [],
    currentInput: '',
    outcome: 'playing',
    startedAtMs: params.nowMs ?? Date.now(),
  };
}

/**
 * Two-pass mathematically exact letter evaluation that respects repeated-letter frequencies:
 * - Pass 1 marks exact-position matches ('correct') and consumes those occurrences from the secret.
 * - Pass 2 marks remaining letters as 'present' only if unconsumed occurrences remain in the secret,
 *   otherwise 'absent'.
 */
export function evaluateWordGuess(
  rawGuess: string,
  rawSecret: string
): LetterFeedback[] {
  const guess = normalizeWordInput(rawGuess);
  const secret = normalizeWordInput(rawSecret);
  const len = secret.length;

  if (guess.length !== len) {
    throw new Error(`Guess length (${guess.length}) must match secret length (${len}).`);
  }

  const result: LetterFeedback[] = new Array<LetterFeedback>(len).fill('absent');
  const remainingCounts: Record<string, number> = {};

  // Pass 1: exact matches
  for (let i = 0; i < len; i++) {
    const secretChar = secret[i];
    if (guess[i] === secretChar) {
      result[i] = 'correct';
    } else {
      remainingCounts[secretChar] = (remainingCounts[secretChar] ?? 0) + 1;
    }
  }

  // Pass 2: misplaced letters bounded by remaining frequency
  for (let i = 0; i < len; i++) {
    if (result[i] === 'correct') continue;
    const guessChar = guess[i];
    const available = remainingCounts[guessChar] ?? 0;
    if (available > 0) {
      result[i] = 'present';
      remainingCounts[guessChar] = available - 1;
    }
  }

  return result;
}

/**
 * Validates a player's guess against length, dictionary, duplicate-guess, and game-over rules.
 */
export function validateWordGuess(
  rawGuess: string,
  state: Pick<WordGuessingState, 'difficulty' | 'wordLength' | 'maxAttempts' | 'guesses' | 'outcome'>
): GuessValidationResult {
  const normalized = normalizeWordInput(rawGuess);

  if (state.outcome !== 'playing' || state.guesses.length >= state.maxAttempts) {
    return {
      valid: false,
      normalized,
      reason: 'game-over',
      message: 'This puzzle is already finished. Start a new game to play again.',
    };
  }

  if (normalized.length === 0) {
    return {
      valid: false,
      normalized,
      reason: 'empty',
      message: `Enter a ${state.wordLength}-letter word to guess.`,
    };
  }

  if (normalized.length !== state.wordLength) {
    return {
      valid: false,
      normalized,
      reason: 'wrong-length',
      message: `Word must be exactly ${state.wordLength} letters.`,
    };
  }

  if (state.guesses.some((row) => row.word === normalized)) {
    return {
      valid: false,
      normalized,
      reason: 'duplicate-guess',
      message: `You already tried "${normalized}". Try a different word.`,
    };
  }

  if (!isAcceptedWord(state.difficulty, normalized)) {
    return {
      valid: false,
      normalized,
      reason: 'not-in-dictionary',
      message: `"${normalized}" is not in the Word Guessing dictionary.`,
    };
  }

  return { valid: true, normalized };
}

/**
 * Pure state transition for appending a single letter to the active guess.
 */
export function appendLetterToInput(state: WordGuessingState, rawLetter: string): WordGuessingState {
  if (state.outcome !== 'playing') return state;
  const letter = normalizeWordInput(rawLetter).slice(0, 1);
  if (!letter || state.currentInput.length >= state.wordLength) {
    return state;
  }
  return {
    ...state,
    currentInput: state.currentInput + letter,
  };
}

/**
 * Pure state transition for removing the last letter from the active guess.
 */
export function removeLetterFromInput(state: WordGuessingState): WordGuessingState {
  if (state.outcome !== 'playing' || state.currentInput.length === 0) {
    return state;
  }
  return {
    ...state,
    currentInput: state.currentInput.slice(0, -1),
  };
}

/**
 * Pure state transition for submitting the current guess.
 * Invalid guesses never consume attempts or mutate the guess list.
 */
export function submitWordGuess(
  state: WordGuessingState,
  overrideGuess?: string
): {
  nextState: WordGuessingState;
  validation: GuessValidationResult;
  evaluatedRow: EvaluatedGuessRow | null;
} {
  const candidate = overrideGuess !== undefined ? overrideGuess : state.currentInput;
  const validation = validateWordGuess(candidate, state);

  if (!validation.valid) {
    return { nextState: state, validation, evaluatedRow: null };
  }

  const feedback = evaluateWordGuess(validation.normalized, state.secretWord);
  const evaluatedRow: EvaluatedGuessRow = {
    word: validation.normalized,
    feedback,
  };

  const nextGuesses = [...state.guesses, evaluatedRow];
  const isWin = feedback.every((f) => f === 'correct');
  const nextOutcome: WordGuessingOutcome = isWin
    ? 'won'
    : nextGuesses.length >= state.maxAttempts
    ? 'lost'
    : 'playing';

  return {
    validation,
    evaluatedRow,
    nextState: {
      ...state,
      guesses: nextGuesses,
      currentInput: '',
      outcome: nextOutcome,
    },
  };
}

const FEEDBACK_PRECEDENCE: Record<LetterFeedback, number> = {
  absent: 1,
  present: 2,
  correct: 3,
};

/**
 * Computes the strongest known feedback state per letter for the on-screen keyboard.
 * Precedence: correct > present > absent. Stronger states are never overwritten by weaker ones.
 */
export function computeKeyboardLetterStates(
  guesses: readonly EvaluatedGuessRow[]
): Record<string, LetterFeedback> {
  const map: Record<string, LetterFeedback> = {};

  for (const row of guesses) {
    for (let i = 0; i < row.word.length; i++) {
      const ch = row.word[i];
      const nextFeedback = row.feedback[i];
      const prevFeedback = map[ch];
      if (
        !prevFeedback ||
        FEEDBACK_PRECEDENCE[nextFeedback] > FEEDBACK_PRECEDENCE[prevFeedback]
      ) {
        map[ch] = nextFeedback;
      }
    }
  }

  return map;
}

export function createEmptyLocalWordGuessingStats(): LocalWordGuessingStats {
  return {
    gamesPlayed: 0,
    wins: 0,
    losses: 0,
    currentStreak: 0,
    bestStreak: 0,
    bestAttempts: null,
    completedByDifficulty: {
      rookie: 0,
      arcade: 0,
      master: 0,
    },
  };
}

export function loadLocalWordGuessingStats(): LocalWordGuessingStats {
  if (typeof window === 'undefined') return createEmptyLocalWordGuessingStats();
  try {
    const raw = window.localStorage.getItem(LOCAL_WORD_GUESSING_STATS_KEY);
    if (!raw) return createEmptyLocalWordGuessingStats();
    const parsed = JSON.parse(raw) as Partial<LocalWordGuessingStats>;
    return {
      gamesPlayed: typeof parsed.gamesPlayed === 'number' ? parsed.gamesPlayed : 0,
      wins: typeof parsed.wins === 'number' ? parsed.wins : 0,
      losses: typeof parsed.losses === 'number' ? parsed.losses : 0,
      currentStreak: typeof parsed.currentStreak === 'number' ? parsed.currentStreak : 0,
      bestStreak: typeof parsed.bestStreak === 'number' ? parsed.bestStreak : 0,
      bestAttempts: typeof parsed.bestAttempts === 'number' ? parsed.bestAttempts : null,
      completedByDifficulty: {
        rookie: parsed.completedByDifficulty?.rookie ?? 0,
        arcade: parsed.completedByDifficulty?.arcade ?? 0,
        master: parsed.completedByDifficulty?.master ?? 0,
      },
    };
  } catch {
    return createEmptyLocalWordGuessingStats();
  }
}

export function saveLocalWordGuessingResult(params: {
  difficulty: WordGuessingDifficultyId;
  won: boolean;
  attemptsUsed: number;
}): { stats: LocalWordGuessingStats; isNewBest: boolean } {
  const prev = loadLocalWordGuessingStats();
  const nextStreak = params.won ? prev.currentStreak + 1 : 0;
  const nextBestStreak = Math.max(prev.bestStreak, nextStreak);
  const isNewBest =
    params.won && (prev.bestAttempts === null || params.attemptsUsed < prev.bestAttempts);
  const nextBestAttempts = params.won
    ? prev.bestAttempts === null
      ? params.attemptsUsed
      : Math.min(prev.bestAttempts, params.attemptsUsed)
    : prev.bestAttempts;

  const next: LocalWordGuessingStats = {
    gamesPlayed: prev.gamesPlayed + 1,
    wins: prev.wins + (params.won ? 1 : 0),
    losses: prev.losses + (params.won ? 0 : 1),
    currentStreak: nextStreak,
    bestStreak: nextBestStreak,
    bestAttempts: nextBestAttempts,
    completedByDifficulty: {
      ...prev.completedByDifficulty,
      [params.difficulty]:
        prev.completedByDifficulty[params.difficulty] + (params.won ? 1 : 0),
    },
  };

  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(LOCAL_WORD_GUESSING_STATS_KEY, JSON.stringify(next));
    } catch {
      // Ignore storage quota errors
    }
  }

  return { stats: next, isNewBest };
}

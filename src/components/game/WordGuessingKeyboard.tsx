/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { Delete, CornerDownLeft } from 'lucide-react';
import type { LetterFeedback } from '../../logic/wordGuessing';

const KEYBOARD_ROWS: readonly (readonly string[])[] = [
  ['Q', 'W', 'E', 'R', 'T', 'Y', 'U', 'I', 'O', 'P'],
  ['A', 'S', 'D', 'F', 'G', 'H', 'J', 'K', 'L'],
  ['ENTER', 'Z', 'X', 'C', 'V', 'B', 'N', 'M', 'BACKSPACE'],
];

export interface WordGuessingKeyboardProps {
  letterStates: Record<string, LetterFeedback>;
  disabled?: boolean;
  onLetter: (letter: string) => void;
  onEnter: () => void;
  onBackspace: () => void;
}

function getKeyVisualClasses(state: LetterFeedback | undefined): string {
  switch (state) {
    case 'correct':
      return 'bg-[#43C96A] text-[#171329] border-[#43C96A] font-extrabold shadow-sm';
    case 'present':
      return 'bg-[#FFC66D] text-[#171329] border-[#FFC66D] font-extrabold shadow-sm';
    case 'absent':
      return 'bg-[#171329] text-[#FFF0D7]/35 border-[#2E264A]';
    default:
      return 'bg-[#292342] hover:bg-[#352E54] text-[#FFF0D7] border-[#3D345F] hover:border-[#56E0CB]/60';
  }
}

function getKeyAriaLabel(key: string, state: LetterFeedback | undefined): string {
  if (key === 'ENTER') return 'Submit guess';
  if (key === 'BACKSPACE') return 'Delete last letter';
  if (state === 'correct') return `${key}, correct position`;
  if (state === 'present') return `${key}, present in another position`;
  if (state === 'absent') return `${key}, not in word`;
  return key;
}

/**
 * Compact, responsive Pixel Afterglow QWERTY on-screen keyboard.
 * - Tuned for 1366x768+ desktop viewports (38–40px rows) so the full grid + keyboard
 *   stay visible without zooming or vertical scrolling.
 * - Touch-friendly on mobile (42px+ tap targets) with safe-area bottom inset.
 * - Preserves strongest-state colour precedence (correct > present > absent).
 */
export const WordGuessingKeyboard: React.FC<WordGuessingKeyboardProps> = ({
  letterStates,
  disabled = false,
  onLetter,
  onEnter,
  onBackspace,
}) => {
  return (
    <div
      className="w-full max-w-[460px] mx-auto space-y-1 select-none pb-[max(0.15rem,env(safe-area-inset-bottom))]"
      role="group"
      aria-label="On-screen keyboard"
      data-testid="word-guessing-keyboard"
    >
      {KEYBOARD_ROWS.map((row, rowIdx) => (
        <div
          key={rowIdx}
          className={`flex items-center justify-center gap-1 ${
            rowIdx === 1 ? 'px-2.5 sm:px-4' : ''
          }`}
        >
          {row.map((key) => {
            const isAction = key === 'ENTER' || key === 'BACKSPACE';
            const state = isAction ? undefined : letterStates[key];

            const handleClick = () => {
              if (disabled) return;
              if (key === 'ENTER') {
                onEnter();
              } else if (key === 'BACKSPACE') {
                onBackspace();
              } else {
                onLetter(key);
              }
            };

            return (
              <button
                key={key}
                type="button"
                disabled={disabled}
                onClick={handleClick}
                aria-label={getKeyAriaLabel(key, state)}
                data-testid={`wg-key-${key}`}
                data-key-state={state ?? 'unused'}
                className={`h-[42px] sm:h-[38px] md:h-[40px] rounded-lg border text-xs sm:text-[13px] font-bold flex items-center justify-center transition-colors cursor-pointer touch-manipulation active:scale-95 disabled:opacity-55 disabled:cursor-not-allowed ${
                  isAction
                    ? 'flex-[1.55] px-1.5 sm:px-2.5 bg-[#322B50] hover:bg-[#3E3662] text-[#56E0CB] border-[#56E0CB]/50'
                    : `flex-1 min-w-0 px-0.5 ${getKeyVisualClasses(state)}`
                }`}
              >
                {key === 'ENTER' ? (
                  <span className="inline-flex items-center gap-1 text-[10px] sm:text-[11px] font-bold uppercase">
                    <CornerDownLeft className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                    <span className="hidden xs:inline sm:inline">Enter</span>
                  </span>
                ) : key === 'BACKSPACE' ? (
                  <Delete className="w-4 h-4 shrink-0" aria-hidden="true" />
                ) : (
                  key
                )}
              </button>
            );
          })}
        </div>
      ))}
    </div>
  );
};

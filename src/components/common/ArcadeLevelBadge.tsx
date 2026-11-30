/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';

export interface ArcadeLevelBadgeProps {
  /** Authoritative Arcade Level for a registered player (omitted for anonymous/unknown). */
  level?: number | null;
  /** Optional Arcade rank title shown as an accessible tooltip. */
  title?: string | null;
  /** Compact size variant for waiting rooms, scoreboards, and results. */
  size?: 'xs' | 'sm';
  /** Optional test id for automated assertions. */
  testId?: string;
}

/**
 * Compact retro Arcade Level badge (`LVL X`) displayed beside registered player
 * usernames across multiplayer waiting rooms, scoreboards, and results screens.
 * Renders nothing when `level` is missing (e.g., anonymous guests).
 */
export const ArcadeLevelBadge: React.FC<ArcadeLevelBadgeProps> = ({
  level,
  title,
  size = 'xs',
  testId,
}) => {
  if (typeof level !== 'number' || !Number.isFinite(level) || level < 1) {
    return null;
  }

  const safeLevel = Math.floor(level);
  const tooltip = title ? `Level ${safeLevel} · ${title}` : `Arcade Level ${safeLevel}`;

  return (
    <span
      title={tooltip}
      aria-label={tooltip}
      data-testid={testId ?? 'arcade-level-badge'}
      className={`inline-flex items-center shrink-0 rounded font-['Press_Start_2P'] uppercase tracking-tight bg-[#FFC66D]/15 border border-[#FFC66D]/45 text-[#FFC66D] leading-none whitespace-nowrap ${
        size === 'sm'
          ? 'px-1.5 py-0.5 text-[8px] sm:text-[9px]'
          : 'px-1.5 py-[3px] text-[7px] sm:text-[8px]'
      }`}
    >
      LVL {safeLevel}
    </span>
  );
};

/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { RefreshCw, Sparkles, Clock, X } from 'lucide-react';

export interface UpdateNotificationBannerProps {
  updateAvailable: boolean;
  isUpdating: boolean;
  dismissed: boolean;
  deferredUntilSafe: boolean;
  isActiveGameplay: boolean;
  onUpdateNow: () => void;
  onDeferUntilSafe: () => void;
  onCancelDefer: () => void;
  onDismiss: () => void;
}

/**
 * Unobtrusive Pixel Afterglow update toast anchored bottom-left so it never
 * covers the top navigation bar or the bottom-right multiplayer chat launcher.
 */
export const UpdateNotificationBanner: React.FC<UpdateNotificationBannerProps> = ({
  updateAvailable,
  isUpdating,
  dismissed,
  deferredUntilSafe,
  isActiveGameplay,
  onUpdateNow,
  onDeferUntilSafe,
  onCancelDefer,
  onDismiss,
}) => {
  if (!updateAvailable || dismissed) return null;

  // Compact deferred indicator while player finishes an active match
  if (deferredUntilSafe && isActiveGameplay) {
    return (
      <div
        role="status"
        aria-live="polite"
        data-testid="pwa-update-deferred-pill"
        className="fixed bottom-[max(1rem,env(safe-area-inset-bottom))] left-3 sm:left-5 z-50 max-w-[calc(100vw-6.5rem)] sm:max-w-sm rounded-xl bg-[#201A36]/95 backdrop-blur-md border border-[#56E0CB]/60 px-3 py-2 shadow-[0_8px_28px_rgba(10,7,22,0.85)] flex items-center gap-2 text-xs text-[#FFF0D7]"
      >
        <Clock className="w-3.5 h-3.5 text-[#FFC66D] shrink-0" aria-hidden="true" />
        <span className="truncate">Update queued for after this match</span>
        <button
          type="button"
          onClick={onCancelDefer}
          data-testid="pwa-update-cancel-defer-btn"
          className="px-2 py-0.5 rounded-md bg-[#292342] hover:bg-[#322B50] text-[11px] font-semibold text-[#56E0CB] shrink-0 cursor-pointer"
        >
          Cancel
        </button>
      </div>
    );
  }

  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="pwa-update-banner"
      className="fixed bottom-[max(1rem,env(safe-area-inset-bottom))] left-3 right-3 sm:right-auto sm:left-5 sm:max-w-md z-50 rounded-2xl bg-[#201A36]/98 backdrop-blur-md border-2 border-[#56E0CB]/80 p-3.5 shadow-[0_12px_36px_rgba(10,7,22,0.9)] text-[#FFF0D7]"
    >
      <div className="flex items-start gap-2.5">
        <div className="w-8 h-8 rounded-lg bg-[#171329] border border-[#56E0CB]/60 flex items-center justify-center shrink-0 mt-0.5">
          <Sparkles className="w-4 h-4 text-[#FFC66D]" aria-hidden="true" />
        </div>

        <div className="flex-1 min-w-0">
          <p className="font-pixel text-[9px] sm:text-[10px] text-[#56E0CB] uppercase tracking-wide">
            UPDATE AVAILABLE
          </p>
          <p className="text-xs sm:text-sm font-medium text-[#FFF0D7] mt-0.5 leading-snug">
            A new version of Pixel Afterglow is available.
          </p>
          {isActiveGameplay && (
            <p
              className="text-[11px] text-[#FFC66D]/90 mt-1 leading-snug"
              data-testid="pwa-update-gameplay-notice"
            >
              Your current match will not be interrupted. Update now or automatically after your game.
            </p>
          )}

          <div className="flex flex-wrap items-center gap-2 mt-2.5">
            <button
              type="button"
              onClick={onUpdateNow}
              disabled={isUpdating}
              data-testid="pwa-update-now-btn"
              className="inline-flex items-center gap-1.5 px-3.5 py-2 min-h-[36px] rounded-xl bg-[#56E0CB] hover:bg-[#6eead8] text-[#171329] font-bold text-xs transition-colors cursor-pointer disabled:opacity-60 touch-manipulation"
            >
              <RefreshCw
                className={`w-3.5 h-3.5 shrink-0 ${isUpdating ? 'animate-spin' : ''}`}
                aria-hidden="true"
              />
              <span>{isUpdating ? 'Updating...' : 'Update Now'}</span>
            </button>

            {isActiveGameplay && !isUpdating && (
              <button
                type="button"
                onClick={onDeferUntilSafe}
                data-testid="pwa-update-after-match-btn"
                className="inline-flex items-center gap-1.5 px-3 py-2 min-h-[36px] rounded-xl bg-[#292342] hover:bg-[#322B50] border border-[#FFC66D]/50 text-[#FFC66D] font-semibold text-xs transition-colors cursor-pointer touch-manipulation"
              >
                <Clock className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                <span>After Match</span>
              </button>
            )}
          </div>
        </div>

        <button
          type="button"
          onClick={onDismiss}
          disabled={isUpdating}
          aria-label="Dismiss update notification"
          data-testid="pwa-update-dismiss-btn"
          className="p-1.5 rounded-lg text-[#FFF0D7]/65 hover:text-[#FFF0D7] hover:bg-[#292342] transition-colors shrink-0 cursor-pointer disabled:opacity-40"
        >
          <X className="w-4 h-4" aria-hidden="true" />
        </button>
      </div>
    </div>
  );
};

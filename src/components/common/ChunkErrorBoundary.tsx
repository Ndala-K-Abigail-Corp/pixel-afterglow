/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { RefreshCw, AlertTriangle } from 'lucide-react';
import { attemptStaleChunkRecovery, isStaleChunkError } from '../../logic/chunkRecovery';

interface ChunkErrorBoundaryProps {
  children: React.ReactNode;
}

interface ChunkErrorBoundaryState {
  hasError: boolean;
  isChunkError: boolean;
}

/**
 * Catches dynamic-import / lazy-chunk failures (e.g., when a returning user's
 * old shell requests a chunk removed after a deployment), attempts one safe
 * reload, and shows a friendly manual recovery screen if recovery fails.
 */
export class ChunkErrorBoundary extends React.Component<
  ChunkErrorBoundaryProps,
  ChunkErrorBoundaryState
> {
  constructor(props: ChunkErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, isChunkError: false };
  }

  static getDerivedStateFromError(error: Error): ChunkErrorBoundaryState {
    return {
      hasError: true,
      isChunkError: isStaleChunkError(error),
    };
  }

  componentDidCatch(error: Error): void {
    if (isStaleChunkError(error)) {
      attemptStaleChunkRecovery(error);
    }
  }

  private handleManualReload = (): void => {
    if (typeof window !== 'undefined') {
      window.location.reload();
    }
  };

  render(): React.ReactNode {
    if (!this.state.hasError) {
      return this.props.children;
    }

    return (
      <div
        role="alert"
        data-testid="chunk-error-recovery-view"
        className="max-w-md mx-auto my-12 px-4"
      >
        <div className="p-6 rounded-2xl bg-[#201A36] border-2 border-[#FFC66D]/70 text-center space-y-3 shadow-xl">
          <AlertTriangle className="w-8 h-8 text-[#FFC66D] mx-auto" aria-hidden="true" />
          <h2 className="font-pixel text-xs sm:text-sm text-[#FFC66D]">
            {this.state.isChunkError ? 'NEW VERSION AVAILABLE' : 'SOMETHING WENT WRONG'}
          </h2>
          <p className="text-xs sm:text-sm text-[#FFF0D7]/80 leading-relaxed">
            {this.state.isChunkError
              ? 'A newer version of Pixel Afterglow was deployed while this page was open. Reload to load the latest files.'
              : 'An unexpected error interrupted this screen. Reloading should get you right back in.'}
          </p>
          <button
            type="button"
            onClick={this.handleManualReload}
            data-testid="chunk-error-reload-btn"
            className="inline-flex items-center justify-center gap-2 px-5 py-2.5 rounded-xl bg-[#56E0CB] hover:bg-[#6eead8] text-[#171329] font-bold text-xs cursor-pointer"
          >
            <RefreshCw className="w-4 h-4" aria-hidden="true" />
            <span>Reload Pixel Afterglow</span>
          </button>
        </div>
      </div>
    );
  }
}

/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { getAppVersionInfo } from './appVersion';

export const CHUNK_RECOVERY_STORAGE_KEY = 'pixel_afterglow_chunk_recovery_v1';
export const CHUNK_RECOVERY_COOLDOWN_MS = 60_000;

interface ChunkRecoveryRecord {
  timestamp: number;
  buildId: string;
}

const STALE_CHUNK_PATTERNS: readonly RegExp[] = [
  /Failed to fetch dynamically imported module/i,
  /Importing a module script failed/i,
  /error loading dynamically imported module/i,
  /Loading chunk [\w-]+ failed/i,
  /Loading CSS chunk [\w-]+ failed/i,
  /Unable to preload CSS/i,
  /ChunkLoadError/i,
];

/**
 * Identifies genuine stale-deployment / missing-chunk errors without treating
 * unrelated JavaScript runtime bugs as reload triggers.
 */
export function isStaleChunkError(error: unknown): boolean {
  if (!error) return false;

  const name =
    typeof error === 'object' && error !== null && 'name' in error
      ? String((error as { name?: unknown }).name ?? '')
      : '';
  const message =
    typeof error === 'string'
      ? error
      : typeof error === 'object' && error !== null && 'message' in error
      ? String((error as { message?: unknown }).message ?? '')
      : '';

  if (name === 'ChunkLoadError') return true;
  return STALE_CHUNK_PATTERNS.some((pattern) => pattern.test(message) || pattern.test(name));
}

function readRecoveryRecord(storage: Storage | null): ChunkRecoveryRecord | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(CHUNK_RECOVERY_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<ChunkRecoveryRecord>;
    if (typeof parsed.timestamp === 'number' && typeof parsed.buildId === 'string') {
      return { timestamp: parsed.timestamp, buildId: parsed.buildId };
    }
    return null;
  } catch {
    return null;
  }
}

function writeRecoveryRecord(storage: Storage | null, record: ChunkRecoveryRecord): void {
  if (!storage) return;
  try {
    storage.setItem(CHUNK_RECOVERY_STORAGE_KEY, JSON.stringify(record));
  } catch {
    // Ignore storage errors (private browsing / quota)
  }
}

export interface StaleChunkRecoveryResult {
  attempted: boolean;
  reason: 'reloading' | 'not-chunk-error' | 'cooldown-active';
}

/**
 * Attempts a single guarded reload to recover from a stale lazy-loaded chunk.
 * Uses a sessionStorage cooldown window to prevent infinite reload loops while
 * preserving player identity, localStorage records, and active room session keys.
 */
export function attemptStaleChunkRecovery(
  error: unknown,
  options?: {
    nowMs?: number;
    storage?: Storage | null;
    reloadFn?: () => void;
    buildId?: string;
  }
): StaleChunkRecoveryResult {
  if (!isStaleChunkError(error)) {
    return { attempted: false, reason: 'not-chunk-error' };
  }

  const nowMs = options?.nowMs ?? Date.now();
  const buildId = options?.buildId ?? getAppVersionInfo().buildId;
  const storage =
    options?.storage !== undefined
      ? options.storage
      : typeof window !== 'undefined'
      ? window.sessionStorage
      : null;

  const previous = readRecoveryRecord(storage);
  if (previous && nowMs - previous.timestamp < CHUNK_RECOVERY_COOLDOWN_MS) {
    console.warn(
      `[Pixel Afterglow] Stale chunk recovery skipped (cooldown active, build ${buildId}).`
    );
    return { attempted: false, reason: 'cooldown-active' };
  }

  writeRecoveryRecord(storage, { timestamp: nowMs, buildId });
  console.info(
    `[Pixel Afterglow] Detected outdated lazy-loaded chunk on build ${buildId}. Reloading safely to fetch latest assets.`
  );

  const reloadFn =
    options?.reloadFn ??
    (() => {
      if (typeof window !== 'undefined') {
        window.location.reload();
      }
    });
  reloadFn();

  return { attempted: true, reason: 'reloading' };
}

/**
 * Installs the Vite `vite:preloadError` global listener for stale dynamic imports.
 * Returns an unsubscribe cleanup function.
 */
export function installGlobalChunkErrorHandlers(options?: {
  reloadFn?: () => void;
  storage?: Storage | null;
}): () => void {
  if (typeof window === 'undefined') return () => {};

  const handlePreloadError = (event: Event) => {
    const payload = (event as CustomEvent).detail ?? event;
    const result = attemptStaleChunkRecovery(
      payload instanceof Error ? payload : new Error('Failed to fetch dynamically imported module'),
      options
    );
    if (result.attempted) {
      event.preventDefault();
    }
  };

  window.addEventListener('vite:preloadError', handlePreloadError);
  return () => {
    window.removeEventListener('vite:preloadError', handlePreloadError);
  };
}

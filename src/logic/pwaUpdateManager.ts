/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useState, useCallback, useRef } from 'react';
import {
  fetchLatestRemoteVersion,
  getAppVersionInfo,
  isRemoteVersionNewer,
} from './appVersion';

/** Minimum interval between visibility/focus/online update checks (ms). */
export const UPDATE_CHECK_THROTTLE_MS = 30_000;
/** Periodic background update check interval while the app stays open (15 minutes). */
export const UPDATE_CHECK_INTERVAL_MS = 15 * 60 * 1000;
/** Fallback timeout if `controllerchange` doesn't fire after requesting SW activation. */
export const UPDATE_RELOAD_FALLBACK_MS = 2_500;

export interface PwaUpdateState {
  updateAvailable: boolean;
  isUpdating: boolean;
  offlineReady: boolean;
  detectedBuildId: string | null;
  dismissed: boolean;
  deferredUntilSafe: boolean;
}

export type RegisterServiceWorkerFn = (
  scriptURL: string,
  options?: RegistrationOptions
) => Promise<ServiceWorkerRegistration>;

export interface PwaUpdateManagerDeps {
  registerSwFn?: RegisterServiceWorkerFn;
  fetchImpl?: typeof fetch;
  reloadFn?: () => void;
  nowFn?: () => number;
  currentBuildId?: string;
  /** Allow overriding production-only SW registration in tests. */
  enableSwRegistration?: boolean;
}

export interface PwaUpdateController {
  getState: () => PwaUpdateState;
  subscribe: (listener: (state: PwaUpdateState) => void) => () => void;
  start: () => () => void;
  checkForUpdates: (force?: boolean) => Promise<boolean>;
  applyUpdate: () => Promise<void>;
  deferUpdateUntilSafe: () => void;
  cancelDeferredUpdate: () => void;
  dismissUpdate: () => void;
}

/**
 * Framework-agnostic PWA update controller using the standard Service Worker API
 * (`updateViaCache: 'none'`) paired with Workbox `registerType: 'prompt'`.
 *
 * - Registers `/sw.js` with `updateViaCache: 'none'` so browsers never serve a cached SW script.
 * - Detects waiting service workers on startup and via `updatefound` -> `installed`.
 * - Checks for updates on startup, `visibilitychange` (returning users after inactivity),
 *   window `focus`, network reconnect (`online`), and periodic 15-minute intervals.
 * - Cross-checks `/version.json` (`cache: 'no-store'`) so returning users are never
 *   trapped by throttled SW checks or stale caches.
 * - Activates the waiting SW via `{ type: 'SKIP_WAITING' }` and performs a single guarded
 *   reload only when triggered (by the player or after a deferred safe gameplay boundary).
 */
export function createPwaUpdateController(deps: PwaUpdateManagerDeps = {}): PwaUpdateController {
  const fetchImpl =
    deps.fetchImpl ?? (typeof fetch === 'function' ? fetch.bind(globalThis) : undefined);
  const reloadFn =
    deps.reloadFn ??
    (() => {
      if (typeof window !== 'undefined') {
        window.location.reload();
      }
    });
  const nowFn = deps.nowFn ?? (() => Date.now());
  const currentBuildId = deps.currentBuildId ?? getAppVersionInfo().buildId;
  const shouldRegisterSw =
    deps.enableSwRegistration ??
    (typeof import.meta !== 'undefined' && Boolean(import.meta.env?.PROD));

  let state: PwaUpdateState = {
    updateAvailable: false,
    isUpdating: false,
    offlineReady: false,
    detectedBuildId: null,
    dismissed: false,
    deferredUntilSafe: false,
  };

  const listeners = new Set<(next: PwaUpdateState) => void>();
  let registrationRef: ServiceWorkerRegistration | null = null;
  let lastCheckAt = 0;
  let hasTriggeredReload = false;
  let started = false;

  const emit = (patch: Partial<PwaUpdateState>) => {
    state = { ...state, ...patch };
    listeners.forEach((fn) => fn(state));
  };

  const triggerGuardedReload = () => {
    if (hasTriggeredReload) return;
    hasTriggeredReload = true;
    reloadFn();
  };

  const markUpdateAvailable = (remoteBuildId: string | null) => {
    const isDifferentBuild =
      Boolean(remoteBuildId) && remoteBuildId !== state.detectedBuildId;
    emit({
      updateAvailable: true,
      detectedBuildId: remoteBuildId ?? state.detectedBuildId,
      dismissed: isDifferentBuild ? false : state.dismissed,
    });
  };

  const attachRegistrationListeners = (registration: ServiceWorkerRegistration) => {
    registrationRef = registration;

    // A new service worker was already installed and waiting before this page loaded
    if (registration.waiting) {
      console.info(
        `[Pixel Afterglow] Waiting service worker detected on load (current build ${currentBuildId}).`
      );
      markUpdateAvailable(state.detectedBuildId);
    }

    const handleUpdateFound = () => {
      const installing = registration.installing;
      if (!installing) return;
      installing.addEventListener('statechange', () => {
        if (installing.state === 'installed') {
          if (typeof navigator !== 'undefined' && navigator.serviceWorker?.controller) {
            console.info(
              `[Pixel Afterglow] New service worker installed and waiting (current build ${currentBuildId}).`
            );
            markUpdateAvailable(state.detectedBuildId);
          } else {
            emit({ offlineReady: true });
          }
        }
      });
    };

    registration.addEventListener('updatefound', handleUpdateFound);
  };

  const checkForUpdates = async (force = false): Promise<boolean> => {
    const now = nowFn();
    if (!force && now - lastCheckAt < UPDATE_CHECK_THROTTLE_MS) {
      return state.updateAvailable;
    }
    lastCheckAt = now;

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      return state.updateAvailable;
    }

    let foundUpdate = false;

    // 1. Ask the browser to check `/sw.js` for a byte-different service worker
    if (registrationRef && typeof registrationRef.update === 'function') {
      try {
        await registrationRef.update();
        if (registrationRef.waiting) {
          foundUpdate = true;
          markUpdateAvailable(state.detectedBuildId);
        }
      } catch {
        // Offline or transient SW check failure — ignore safely
      }
    }

    // 2. Cross-check `/version.json` with `cache: 'no-store'` for returning users
    if (fetchImpl) {
      const remote = await fetchLatestRemoteVersion(fetchImpl);
      if (remote && isRemoteVersionNewer(currentBuildId, remote.buildId)) {
        foundUpdate = true;
        console.info(
          `[Pixel Afterglow] New deployment detected: ${remote.version} (${remote.buildId}) vs running ${currentBuildId}.`
        );
        markUpdateAvailable(remote.buildId);
      }
    }

    return foundUpdate || state.updateAvailable;
  };

  const applyUpdate = async (): Promise<void> => {
    if (state.isUpdating || hasTriggeredReload) return;
    emit({ isUpdating: true, deferredUntilSafe: false });

    const fallbackTimer = setTimeout(() => {
      triggerGuardedReload();
    }, UPDATE_RELOAD_FALLBACK_MS);

    try {
      if (registrationRef?.waiting) {
        registrationRef.waiting.postMessage({ type: 'SKIP_WAITING' });
        return;
      }

      // If no waiting worker yet, try one quick SW update check before reloading
      if (registrationRef && typeof registrationRef.update === 'function') {
        await registrationRef.update().catch(() => {});
        if (registrationRef.waiting) {
          registrationRef.waiting.postMessage({ type: 'SKIP_WAITING' });
          return;
        }
      }

      clearTimeout(fallbackTimer);
      triggerGuardedReload();
    } catch {
      clearTimeout(fallbackTimer);
      triggerGuardedReload();
    }
  };

  const deferUpdateUntilSafe = () => {
    if (!state.updateAvailable) return;
    emit({ deferredUntilSafe: true, dismissed: false });
  };

  const cancelDeferredUpdate = () => {
    emit({ deferredUntilSafe: false });
  };

  const dismissUpdate = () => {
    emit({ dismissed: true, deferredUntilSafe: false });
  };

  const start = (): (() => void) => {
    if (started || typeof window === 'undefined') {
      return () => {};
    }
    started = true;

    const handleControllerChange = () => {
      if (state.isUpdating) {
        triggerGuardedReload();
      }
    };

    const hasSwSupport =
      typeof navigator !== 'undefined' &&
      'serviceWorker' in navigator &&
      navigator.serviceWorker != null;

    if (hasSwSupport) {
      navigator.serviceWorker.addEventListener('controllerchange', handleControllerChange);
      if (shouldRegisterSw) {
        const registerFn: RegisterServiceWorkerFn =
          deps.registerSwFn ??
          ((url, opts) => navigator.serviceWorker.register(url, opts));

        void registerFn('/sw.js', { scope: '/', updateViaCache: 'none' })
          .then((registration) => {
            if (registration) {
              attachRegistrationListeners(registration);
            }
          })
          .catch((error) => {
            console.warn('[Pixel Afterglow] Service worker registration failed:', error);
          });
      }
    }

    // Perform an initial remote version check on startup
    void checkForUpdates(true);

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void checkForUpdates(false);
      }
    };
    const handleFocus = () => {
      void checkForUpdates(false);
    };
    const handleOnline = () => {
      void checkForUpdates(true);
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('focus', handleFocus);
    window.addEventListener('online', handleOnline);

    const intervalId = window.setInterval(() => {
      if (document.visibilityState === 'visible') {
        void checkForUpdates(false);
      }
    }, UPDATE_CHECK_INTERVAL_MS);

    return () => {
      started = false;
      document.removeEventListener('visibilitychange', handleVisibilityChange);
      window.removeEventListener('focus', handleFocus);
      window.removeEventListener('online', handleOnline);
      window.clearInterval(intervalId);
      if (hasSwSupport) {
        navigator.serviceWorker.removeEventListener('controllerchange', handleControllerChange);
      }
    };
  };

  return {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    start,
    checkForUpdates,
    applyUpdate,
    deferUpdateUntilSafe,
    cancelDeferredUpdate,
    dismissUpdate,
  };
}

let sharedController: PwaUpdateController | null = null;

function getSharedPwaUpdateController(): PwaUpdateController {
  if (!sharedController) {
    sharedController = createPwaUpdateController();
  }
  return sharedController;
}

/**
 * React hook integrating the PWA update lifecycle with active gameplay safety.
 *
 * When a player chooses "After Match" during active gameplay, the update applies
 * automatically as soon as `isActiveGameplay` transitions from `true` to `false`.
 */
export function usePwaUpdates(options: {
  isActiveGameplay: boolean;
  controller?: PwaUpdateController;
}) {
  const controller = options.controller ?? getSharedPwaUpdateController();
  const [updateState, setUpdateState] = useState<PwaUpdateState>(() => controller.getState());
  const prevActiveGameplayRef = useRef<boolean>(options.isActiveGameplay);

  useEffect(() => {
    const unsubscribe = controller.subscribe(setUpdateState);
    const stop = controller.start();
    return () => {
      unsubscribe();
      stop();
    };
  }, [controller]);

  // If the player deferred the update until leaving/completing gameplay, apply cleanly now
  useEffect(() => {
    const wasPlaying = prevActiveGameplayRef.current;
    prevActiveGameplayRef.current = options.isActiveGameplay;

    if (
      wasPlaying &&
      !options.isActiveGameplay &&
      updateState.updateAvailable &&
      updateState.deferredUntilSafe &&
      !updateState.isUpdating
    ) {
      void controller.applyUpdate();
    }
  }, [
    options.isActiveGameplay,
    updateState.updateAvailable,
    updateState.deferredUntilSafe,
    updateState.isUpdating,
    controller,
  ]);

  const applyUpdate = useCallback(() => controller.applyUpdate(), [controller]);
  const deferUpdateUntilSafe = useCallback(() => controller.deferUpdateUntilSafe(), [controller]);
  const cancelDeferredUpdate = useCallback(() => controller.cancelDeferredUpdate(), [controller]);
  const dismissUpdate = useCallback(() => controller.dismissUpdate(), [controller]);

  return {
    ...updateState,
    applyUpdate,
    deferUpdateUntilSafe,
    cancelDeferredUpdate,
    dismissUpdate,
  };
}

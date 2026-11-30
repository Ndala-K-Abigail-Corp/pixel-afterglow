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

/** Minimum interval between visibility/focus/pageshow update checks (ms). */
export const UPDATE_CHECK_THROTTLE_MS = 30_000;
/** Periodic background update check interval while the app stays open (15 minutes). */
export const UPDATE_CHECK_INTERVAL_MS = 15 * 60 * 1000;
/** Max time to wait for an installing SW to finish downloading before activating. */
export const WAIT_FOR_INSTALL_TIMEOUT_MS = 10_000;
/** Max time to wait for `controllerchange` after posting `SKIP_WAITING`. */
export const ACTIVATION_CONFIRM_TIMEOUT_MS = 5_000;

export type SwRegistrationStatus = 'unsupported' | 'pending' | 'registered' | 'error';

export type ActivationOutcome =
  | 'idle'
  | 'waiting-for-install'
  | 'activating'
  | 'controller-changed'
  | 'timeout'
  | 'reloaded-direct';

export interface PwaUpdateDiagnostics {
  appVersion: string;
  currentBuildId: string;
  remoteBuildId: string | null;
  swRegistrationStatus: SwRegistrationStatus;
  swScope: string | null;
  hasController: boolean;
  waitingWorkerState: string | null;
  installingWorkerState: string | null;
  activeWorkerState: string | null;
  lastCheckAt: number | null;
  lastCheckResult: string;
  lastDetectedAt: number | null;
  activationAttempted: boolean;
  activationOutcome: ActivationOutcome;
  controllerChanged: boolean;
  lastError: string | null;
}

export interface PwaUpdateState {
  updateAvailable: boolean;
  isUpdating: boolean;
  offlineReady: boolean;
  detectedBuildId: string | null;
  dismissed: boolean;
  deferredUntilSafe: boolean;
  diagnostics: PwaUpdateDiagnostics;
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
  currentVersion?: string;
  /** Allow overriding production-only SW registration in tests. */
  enableSwRegistration?: boolean;
  waitForInstallTimeoutMs?: number;
  activationConfirmTimeoutMs?: number;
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
 * Waits until a registration has a `waiting` worker (either immediately, or by
 * awaiting an in-progress `installing` worker or an `updatefound` event).
 * Prevents premature reloads while the new SW is still downloading precache assets.
 */
async function waitForWaitingWorker(
  registration: ServiceWorkerRegistration,
  timeoutMs: number
): Promise<ServiceWorker | null> {
  if (registration.waiting) {
    return registration.waiting;
  }

  return new Promise<ServiceWorker | null>((resolve) => {
    let settled = false;
    let trackedWorker: ServiceWorker | null = null;

    const cleanup = () => {
      registration.removeEventListener('updatefound', onUpdateFound);
      if (trackedWorker) {
        trackedWorker.removeEventListener('statechange', onStateChange);
      }
      clearTimeout(timer);
    };

    const finish = (worker: ServiceWorker | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(worker);
    };

    const onStateChange = () => {
      if (registration.waiting) {
        finish(registration.waiting);
        return;
      }
      if (trackedWorker?.state === 'installed') {
        finish(registration.waiting ?? trackedWorker);
        return;
      }
      if (trackedWorker?.state === 'redundant') {
        finish(null);
      }
    };

    const track = (worker: ServiceWorker | null) => {
      if (!worker || worker === trackedWorker) return;
      if (trackedWorker) {
        trackedWorker.removeEventListener('statechange', onStateChange);
      }
      trackedWorker = worker;
      trackedWorker.addEventListener('statechange', onStateChange);
      onStateChange();
    };

    const onUpdateFound = () => {
      track(registration.installing);
    };

    const timer = setTimeout(() => {
      finish(registration.waiting ?? null);
    }, timeoutMs);

    registration.addEventListener('updatefound', onUpdateFound);
    if (registration.installing) {
      track(registration.installing);
    }
  });
}

/**
 * Framework-agnostic PWA update controller using the standard Service Worker API
 * (`updateViaCache: 'none'`) paired with our custom Workbox SW (`src/sw.ts`).
 *
 * Key guarantees for installed PWAs:
 * - Awaits SW registration BEFORE running the initial update check so `registration.update()`
 *   is never skipped on startup.
 * - Replies `{ managed: true }` to `PWA_CLIENT_HANDSHAKE` pings from `src/sw.ts` so managed
 *   clients stay safely in `waiting` while legacy pre-fix PWAs automatically unstick.
 * - Checks on startup, `visibilitychange`, `focus`, `pageshow` (bfcache), `online`, and
 *   every 15 minutes while visible.
 * - `applyUpdate()` awaits any `installing` worker until it reaches `waiting`, posts
 *   `SKIP_WAITING`, waits for genuine `controllerchange`, and reloads exactly once.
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
  const versionInfo = getAppVersionInfo();
  const currentBuildId = deps.currentBuildId ?? versionInfo.buildId;
  const currentVersion = deps.currentVersion ?? versionInfo.version;
  const shouldRegisterSw =
    deps.enableSwRegistration ??
    (typeof import.meta !== 'undefined' && Boolean(import.meta.env?.PROD));
  const waitForInstallTimeoutMs = deps.waitForInstallTimeoutMs ?? WAIT_FOR_INSTALL_TIMEOUT_MS;
  const activationConfirmTimeoutMs =
    deps.activationConfirmTimeoutMs ?? ACTIVATION_CONFIRM_TIMEOUT_MS;

  const readHasController = () =>
    typeof navigator !== 'undefined' && Boolean(navigator.serviceWorker?.controller);

  let state: PwaUpdateState = {
    updateAvailable: false,
    isUpdating: false,
    offlineReady: false,
    detectedBuildId: null,
    dismissed: false,
    deferredUntilSafe: false,
    diagnostics: {
      appVersion: currentVersion,
      currentBuildId,
      remoteBuildId: null,
      swRegistrationStatus:
        typeof navigator !== 'undefined' && 'serviceWorker' in navigator
          ? 'pending'
          : 'unsupported',
      swScope: null,
      hasController: readHasController(),
      waitingWorkerState: null,
      installingWorkerState: null,
      activeWorkerState: null,
      lastCheckAt: null,
      lastCheckResult: 'not-checked',
      lastDetectedAt: null,
      activationAttempted: false,
      activationOutcome: 'idle',
      controllerChanged: false,
      lastError: null,
    },
  };

  const listeners = new Set<(next: PwaUpdateState) => void>();
  let registrationRef: ServiceWorkerRegistration | null = null;
  let lastCheckAt = 0;
  let hasTriggeredReload = false;
  let started = false;

  const syncWorkerDiagnostics = (
    reg: ServiceWorkerRegistration | null
  ): Partial<PwaUpdateDiagnostics> => ({
    swScope: reg?.scope ?? state.diagnostics.swScope,
    hasController: readHasController(),
    waitingWorkerState: reg?.waiting?.state ?? null,
    installingWorkerState: reg?.installing?.state ?? null,
    activeWorkerState: reg?.active?.state ?? null,
  });

  const emit = (
    patch: Partial<Omit<PwaUpdateState, 'diagnostics'>>,
    diagPatch?: Partial<PwaUpdateDiagnostics>
  ) => {
    state = {
      ...state,
      ...patch,
      diagnostics: {
        ...state.diagnostics,
        ...syncWorkerDiagnostics(registrationRef),
        ...(diagPatch ?? {}),
      },
    };
    listeners.forEach((fn) => fn(state));
  };

  const triggerGuardedReload = () => {
    if (hasTriggeredReload) return;
    hasTriggeredReload = true;
    reloadFn();
  };

  const markUpdateAvailable = (remoteBuildId: string | null, reason: string) => {
    const isDifferentBuild =
      Boolean(remoteBuildId) && remoteBuildId !== state.detectedBuildId;
    emit(
      {
        updateAvailable: true,
        detectedBuildId: remoteBuildId ?? state.detectedBuildId,
        dismissed: isDifferentBuild ? false : state.dismissed,
      },
      {
        remoteBuildId: remoteBuildId ?? state.diagnostics.remoteBuildId,
        lastDetectedAt: nowFn(),
        lastCheckResult: reason,
      }
    );
  };

  const attachRegistrationListeners = (registration: ServiceWorkerRegistration) => {
    registrationRef = registration;
    emit({}, { swRegistrationStatus: 'registered', lastError: null });

    if (registration.waiting) {
      console.info(
        `[Pixel Afterglow] Waiting service worker detected on load (current build ${currentBuildId}).`
      );
      markUpdateAvailable(state.detectedBuildId, 'waiting-sw-on-load');
    }

    const trackInstalling = (installing: ServiceWorker | null) => {
      if (!installing) return;
      emit({}, { installingWorkerState: installing.state });
      installing.addEventListener('statechange', () => {
        emit({}, { installingWorkerState: installing.state });
        if (installing.state === 'installed') {
          if (readHasController()) {
            console.info(
              `[Pixel Afterglow] New service worker installed and waiting (current build ${currentBuildId}).`
            );
            markUpdateAvailable(state.detectedBuildId, 'sw-installed-waiting');
          } else {
            emit({ offlineReady: true }, { lastCheckResult: 'offline-ready' });
          }
        }
      });
    };

    if (registration.installing) {
      trackInstalling(registration.installing);
    }

    registration.addEventListener('updatefound', () => {
      trackInstalling(registration.installing);
    });
  };

  const checkForUpdates = async (force = false): Promise<boolean> => {
    const now = nowFn();
    if (!force && now - lastCheckAt < UPDATE_CHECK_THROTTLE_MS) {
      return state.updateAvailable;
    }
    lastCheckAt = now;

    if (typeof navigator !== 'undefined' && navigator.onLine === false) {
      emit({}, { lastCheckAt: now, lastCheckResult: 'offline-skipped' });
      return state.updateAvailable;
    }

    let foundUpdate = false;
    let resultLabel = 'up-to-date';

    // 1. Trigger browser byte-check on `/sw.js`
    if (registrationRef && typeof registrationRef.update === 'function') {
      try {
        await registrationRef.update();
        if (registrationRef.waiting) {
          foundUpdate = true;
          resultLabel = 'sw-waiting';
          markUpdateAvailable(state.detectedBuildId, resultLabel);
        } else if (registrationRef.installing) {
          resultLabel = 'sw-installing';
        }
      } catch (err) {
        emit(
          {},
          {
            lastCheckAt: now,
            lastError: err instanceof Error ? err.message : 'SW update check failed',
          }
        );
      }
    }

    // 2. Cross-check `/version.json` with `cache: 'no-store'`
    if (fetchImpl) {
      const remote = await fetchLatestRemoteVersion(fetchImpl);
      if (remote) {
        if (isRemoteVersionNewer(currentBuildId, remote.buildId)) {
          foundUpdate = true;
          resultLabel = 'remote-version-newer';
          console.info(
            `[Pixel Afterglow] New deployment detected: ${remote.version} (${remote.buildId}) vs running ${currentBuildId}.`
          );
          markUpdateAvailable(remote.buildId, resultLabel);
          // Ensure SW update is also triggered if registration exists
          if (registrationRef && !registrationRef.waiting && !registrationRef.installing) {
            void registrationRef.update().catch(() => {});
          }
        } else {
          emit({}, { remoteBuildId: remote.buildId });
        }
      }
    }

    if (!foundUpdate) {
      emit({}, { lastCheckAt: now, lastCheckResult: resultLabel });
    } else {
      emit({}, { lastCheckAt: now });
    }

    return foundUpdate || state.updateAvailable;
  };

  const applyUpdate = async (): Promise<void> => {
    if (state.isUpdating || hasTriggeredReload) return;
    emit(
      { isUpdating: true, deferredUntilSafe: false },
      { activationAttempted: true, activationOutcome: 'waiting-for-install', lastError: null }
    );

    try {
      // If we have an SW registration, make sure the new worker has actually finished
      // installing into `waiting` before posting SKIP_WAITING (fixes premature reload race!)
      if (registrationRef) {
        let waitingWorker = registrationRef.waiting;

        if (!waitingWorker) {
          if (typeof registrationRef.update === 'function') {
            await registrationRef.update().catch(() => {});
          }
          waitingWorker =
            registrationRef.waiting ??
            (await waitForWaitingWorker(registrationRef, waitForInstallTimeoutMs));
        }

        if (waitingWorker) {
          emit({}, { activationOutcome: 'activating', waitingWorkerState: waitingWorker.state });

          // Wait for controllerchange (confirmed activation) with explicit timeout diagnosis
          const activated = await new Promise<boolean>((resolve) => {
            let done = false;
            const finish = (ok: boolean) => {
              if (done) return;
              done = true;
              clearTimeout(timer);
              if (typeof navigator !== 'undefined' && navigator.serviceWorker) {
                navigator.serviceWorker.removeEventListener('controllerchange', onChange);
              }
              resolve(ok);
            };
            const onChange = () => finish(true);
            const timer = setTimeout(() => finish(false), activationConfirmTimeoutMs);

            if (typeof navigator !== 'undefined' && navigator.serviceWorker) {
              navigator.serviceWorker.addEventListener('controllerchange', onChange);
            }
            waitingWorker.postMessage({ type: 'SKIP_WAITING' });
          });

          if (activated) {
            emit({}, { controllerChanged: true, activationOutcome: 'controller-changed' });
            triggerGuardedReload();
            return;
          }

          // Activation timed out without controllerchange — record explicitly & reload once
          // (NetworkFirst navigation will still fetch fresh HTML when online)
          console.warn(
            `[Pixel Afterglow] SKIP_WAITING timed out after ${activationConfirmTimeoutMs}ms without controllerchange; falling back to reload.`
          );
          emit({}, { activationOutcome: 'timeout' });
          triggerGuardedReload();
          return;
        }
      }

      // No waiting SW (e.g. non-SW browser or SW already activated via legacy unsticking)
      emit({}, { activationOutcome: 'reloaded-direct' });
      triggerGuardedReload();
    } catch (err) {
      emit(
        { isUpdating: false },
        {
          activationOutcome: 'timeout',
          lastError: err instanceof Error ? err.message : 'Update activation error',
        }
      );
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
      emit({}, { controllerChanged: true, hasController: readHasController() });
      if (state.isUpdating) {
        emit({}, { activationOutcome: 'controller-changed' });
        triggerGuardedReload();
      }
    };

    // Respond to handshake pings from installing src/sw.ts so managed clients stay in `waiting`
    const handleSwMessage = (event: MessageEvent) => {
      if (event.data?.type === 'PWA_CLIENT_HANDSHAKE' && event.ports?.[0]) {
        event.ports[0].postMessage({ managed: true });
      }
    };

    const hasSwSupport =
      typeof navigator !== 'undefined' &&
      'serviceWorker' in navigator &&
      navigator.serviceWorker != null;

    if (hasSwSupport) {
      navigator.serviceWorker.addEventListener('controllerchange', handleControllerChange);
      navigator.serviceWorker.addEventListener('message', handleSwMessage);

      if (shouldRegisterSw) {
        const registerFn: RegisterServiceWorkerFn =
          deps.registerSwFn ??
          ((url, opts) => navigator.serviceWorker.register(url, opts));

        // Await registration BEFORE initial checkForUpdates so registrationRef is ready!
        void registerFn('/sw.js', { scope: '/', updateViaCache: 'none' })
          .then((registration) => {
            if (registration) {
              attachRegistrationListeners(registration);
            }
          })
          .catch((error) => {
            console.warn('[Pixel Afterglow] Service worker registration failed:', error);
            emit(
              {},
              {
                swRegistrationStatus: 'error',
                lastError: error instanceof Error ? error.message : String(error),
              }
            );
          })
          .finally(() => {
            void checkForUpdates(true);
          });
      } else {
        void checkForUpdates(true);
      }
    } else {
      emit({}, { swRegistrationStatus: 'unsupported' });
      void checkForUpdates(true);
    }

    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void checkForUpdates(false);
      }
    };
    const handleFocus = () => {
      void checkForUpdates(false);
    };
    const handlePageShow = (event: PageTransitionEvent) => {
      if (event.persisted) {
        void checkForUpdates(true);
      }
    };
    const handleOnline = () => {
      void checkForUpdates(true);
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    window.addEventListener('focus', handleFocus);
    window.addEventListener('pageshow', handlePageShow);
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
      window.removeEventListener('pageshow', handlePageShow);
      window.removeEventListener('online', handleOnline);
      window.clearInterval(intervalId);
      if (hasSwSupport) {
        navigator.serviceWorker.removeEventListener('controllerchange', handleControllerChange);
        navigator.serviceWorker.removeEventListener('message', handleSwMessage);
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

export function getSharedPwaUpdateController(): PwaUpdateController {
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
  const checkForUpdates = useCallback((force = true) => controller.checkForUpdates(force), [controller]);
  const deferUpdateUntilSafe = useCallback(() => controller.deferUpdateUntilSafe(), [controller]);
  const cancelDeferredUpdate = useCallback(() => controller.cancelDeferredUpdate(), [controller]);
  const dismissUpdate = useCallback(() => controller.dismissUpdate(), [controller]);

  return {
    ...updateState,
    applyUpdate,
    checkForUpdates,
    deferUpdateUntilSafe,
    cancelDeferredUpdate,
    dismissUpdate,
  };
}

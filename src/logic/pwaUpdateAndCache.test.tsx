// @vitest-environment jsdom
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import fs from 'node:fs';
import path from 'node:path';
import {
  isRemoteVersionNewer,
  fetchLatestRemoteVersion,
  getAppVersionInfo,
} from './appVersion';
import {
  createPwaUpdateController,
  usePwaUpdates,
  UPDATE_CHECK_THROTTLE_MS,
  type PwaUpdateController,
} from './pwaUpdateManager';
import {
  isStaleChunkError,
  attemptStaleChunkRecovery,
  CHUNK_RECOVERY_STORAGE_KEY,
  CHUNK_RECOVERY_COOLDOWN_MS,
} from './chunkRecovery';
import { UpdateNotificationBanner } from '../components/common/UpdateNotificationBanner';
import { ChunkErrorBoundary } from '../components/common/ChunkErrorBoundary';

function createMockServiceWorkerEnv(hasController = true) {
  const listeners = new Map<string, Set<EventListener>>();
  const mockSwContainer = {
    controller: hasController ? ({} as ServiceWorker) : null,
    addEventListener: vi.fn((type: string, fn: EventListener) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    }),
    removeEventListener: vi.fn((type: string, fn: EventListener) => {
      listeners.get(type)?.delete(fn);
    }),
    dispatch: (type: string) => {
      listeners.get(type)?.forEach((fn) => fn(new Event(type)));
    },
  };
  Object.defineProperty(navigator, 'serviceWorker', {
    value: mockSwContainer,
    configurable: true,
  });
  return mockSwContainer;
}

describe('PWA Update Management, Service Worker Lifecycle & Cache Strategy', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    window.sessionStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('compares build identifiers safely and fetches remote /version.json with no-store', async () => {
    expect(isRemoteVersionNewer('202611300800-abc1234', '202611300900-def5678')).toBe(true);
    expect(isRemoteVersionNewer('202611300800-abc1234', '202611300800-abc1234')).toBe(false);
    expect(isRemoteVersionNewer('dev', '202611300900-def5678')).toBe(false);
    expect(getAppVersionInfo().version).toBeTruthy();

    const mockFetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({
        version: 'v2.2',
        buildId: '202611300900-new1234',
        builtAt: '2026-11-30T09:00:00.000Z',
      }),
    })) as unknown as typeof fetch;

    const remote = await fetchLatestRemoteVersion(mockFetch);
    expect(remote?.buildId).toBe('202611300900-new1234');
    expect(mockFetch).toHaveBeenCalledWith(
      expect.stringMatching(/^\/version\.json\?t=\d+$/),
      expect.objectContaining({ cache: 'no-store' })
    );

    // Offline fetch failure fails silently
    const failingFetch = vi.fn(async () => {
      throw new Error('Offline');
    }) as unknown as typeof fetch;
    expect(await fetchLatestRemoteVersion(failingFetch)).toBeNull();
  });

  it('registers SW with updateViaCache none, detects waiting SW, checks on return, and activates with single reload', async () => {
    const swContainer = createMockServiceWorkerEnv(true);
    const reloadFn = vi.fn();
    const postMessage = vi.fn(() => {
      // Simulate waiting SW calling self.skipWaiting() -> controllerchange fires
      swContainer.dispatch('controllerchange');
    });
    const registrationUpdate = vi.fn(async () => {});

    const regListeners = new Map<string, EventListener>();
    const installingListeners = new Map<string, EventListener>();
    const mockInstallingWorker = {
      state: 'installing',
      addEventListener: vi.fn((type: string, fn: EventListener) => {
        installingListeners.set(type, fn);
      }),
      postMessage,
    };

    const mockRegistration = {
      update: registrationUpdate,
      waiting: null as unknown as ServiceWorker | null,
      installing: null as unknown as ServiceWorker | null,
      addEventListener: vi.fn((type: string, fn: EventListener) => {
        regListeners.set(type, fn);
      }),
    };

    const registerSwFn = vi.fn(async () => mockRegistration as unknown as ServiceWorkerRegistration);

    let now = 100_000;
    const mockFetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ version: 'v2.2', buildId: 'build-100', builtAt: '' }),
    })) as unknown as typeof fetch;

    const controller = createPwaUpdateController({
      registerSwFn,
      enableSwRegistration: true,
      fetchImpl: mockFetch,
      reloadFn,
      nowFn: () => now,
      currentBuildId: 'build-100',
    });

    const stop = controller.start();
    await Promise.resolve();
    await Promise.resolve();

    expect(registerSwFn).toHaveBeenCalledWith('/sw.js', {
      scope: '/',
      updateViaCache: 'none',
    });
    expect(controller.getState().updateAvailable).toBe(false);

    // Simulate new SW discovered and finishing installation into waiting state
    mockRegistration.installing = mockInstallingWorker as unknown as ServiceWorker;
    regListeners.get('updatefound')?.(new Event('updatefound'));
    mockInstallingWorker.state = 'installed';
    mockRegistration.waiting = mockInstallingWorker as unknown as ServiceWorker;
    installingListeners.get('statechange')?.(new Event('statechange'));

    expect(controller.getState().updateAvailable).toBe(true);
    expect(reloadFn).not.toHaveBeenCalled();

    // Returning user after inactivity triggers registration.update()
    now += UPDATE_CHECK_THROTTLE_MS + 5_000;
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();
    expect(registrationUpdate).toHaveBeenCalled();

    // User clicks Update Now -> posts SKIP_WAITING and reloads ONCE
    await controller.applyUpdate();
    expect(postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
    expect(reloadFn).toHaveBeenCalledTimes(1);

    // Duplicate controllerchange never causes a reload loop
    swContainer.dispatch('controllerchange');
    expect(reloadFn).toHaveBeenCalledTimes(1);
    expect(controller.getState().diagnostics.controllerChanged).toBe(true);
    expect(controller.getState().diagnostics.activationOutcome).toBe('controller-changed');

    stop();
  });

  it('waits for an installing SW to reach waiting before sending SKIP_WAITING (prevents premature reload)', async () => {
    const swContainer = createMockServiceWorkerEnv(true);
    const reloadFn = vi.fn();
    const postMessage = vi.fn(() => {
      swContainer.dispatch('controllerchange');
    });

    const installingListeners = new Map<string, Set<EventListener>>();
    const mockInstallingWorker = {
      state: 'installing',
      addEventListener: vi.fn((type: string, fn: EventListener) => {
        if (!installingListeners.has(type)) installingListeners.set(type, new Set());
        installingListeners.get(type)!.add(fn);
      }),
      removeEventListener: vi.fn((type: string, fn: EventListener) => {
        installingListeners.get(type)?.delete(fn);
      }),
      postMessage,
    };

    const regListeners = new Map<string, Set<EventListener>>();
    const mockRegistration = {
      scope: '/',
      update: vi.fn(async () => {}),
      waiting: null as unknown as ServiceWorker | null,
      installing: mockInstallingWorker as unknown as ServiceWorker | null,
      active: { state: 'activated' } as unknown as ServiceWorker,
      addEventListener: vi.fn((type: string, fn: EventListener) => {
        if (!regListeners.has(type)) regListeners.set(type, new Set());
        regListeners.get(type)!.add(fn);
      }),
      removeEventListener: vi.fn((type: string, fn: EventListener) => {
        regListeners.get(type)?.delete(fn);
      }),
    };

    const controller = createPwaUpdateController({
      registerSwFn: vi.fn(async () => mockRegistration as unknown as ServiceWorkerRegistration),
      enableSwRegistration: true,
      fetchImpl: vi.fn(async () => ({
        ok: true,
        json: async () => ({ version: 'v2.2', buildId: 'build-200', builtAt: '' }),
      })) as unknown as typeof fetch,
      reloadFn,
      currentBuildId: 'build-100',
      waitForInstallTimeoutMs: 2_000,
      activationConfirmTimeoutMs: 2_000,
    });

    const stop = controller.start();
    await new Promise((r) => setTimeout(r, 0));

    // Update detected via /version.json while SW is STILL installing
    expect(controller.getState().updateAvailable).toBe(true);

    // User clicks Update Now while SW is still installing -> must NOT reload yet!
    const applyPromise = controller.applyUpdate();
    await Promise.resolve();
    await Promise.resolve();
    expect(reloadFn).not.toHaveBeenCalled();
    expect(postMessage).not.toHaveBeenCalled();

    // Now installing SW finishes downloading and enters waiting state
    mockInstallingWorker.state = 'installed';
    mockRegistration.installing = null;
    mockRegistration.waiting = mockInstallingWorker as unknown as ServiceWorker;
    installingListeners.get('statechange')?.forEach((fn) => fn(new Event('statechange')));

    await applyPromise;
    expect(postMessage).toHaveBeenCalledWith({ type: 'SKIP_WAITING' });
    expect(reloadFn).toHaveBeenCalledTimes(1);
    expect(controller.getState().diagnostics.activationOutcome).toBe('controller-changed');

    stop();
  });

  it('replies to PWA_CLIENT_HANDSHAKE so managed clients stay waiting while legacy PWAs unstick', () => {
    const swContainer = createMockServiceWorkerEnv(true);
    const controller = createPwaUpdateController({
      enableSwRegistration: false,
      fetchImpl: vi.fn(async () => ({ ok: false })) as unknown as typeof fetch,
      currentBuildId: 'build-100',
    });

    const stop = controller.start();
    const portPostMessage = vi.fn();
    const messageHandler = (swContainer.addEventListener.mock.calls.find(
      (c) => c[0] === 'message'
    )?.[1] ?? null) as ((e: MessageEvent) => void) | null;
    expect(messageHandler).toBeTruthy();

    messageHandler?.({
      data: { type: 'PWA_CLIENT_HANDSHAKE' },
      ports: [{ postMessage: portPostMessage }],
    } as unknown as MessageEvent);

    expect(portPostMessage).toHaveBeenCalledWith({ managed: true });
    stop();
  });

  it('protects active multiplayer gameplay by deferring reload until gameplay ends', async () => {
    createMockServiceWorkerEnv(true);
    const reloadFn = vi.fn();

    const mockFetch = vi.fn(async () => ({
      ok: true,
      json: async () => ({ version: 'v2.2', buildId: 'build-200', builtAt: '' }),
    })) as unknown as typeof fetch;

    const controller: PwaUpdateController = createPwaUpdateController({
      enableSwRegistration: false,
      fetchImpl: mockFetch,
      reloadFn,
      currentBuildId: 'build-100',
    });

    const TestHarness: React.FC<{ isActiveGameplay: boolean }> = ({ isActiveGameplay }) => {
      const updates = usePwaUpdates({ isActiveGameplay, controller });
      return (
        <UpdateNotificationBanner
          updateAvailable={updates.updateAvailable}
          isUpdating={updates.isUpdating}
          dismissed={updates.dismissed}
          deferredUntilSafe={updates.deferredUntilSafe}
          isActiveGameplay={isActiveGameplay}
          onUpdateNow={() => void updates.applyUpdate()}
          onDeferUntilSafe={updates.deferUpdateUntilSafe}
          onCancelDefer={updates.cancelDeferredUpdate}
          onDismiss={updates.dismissUpdate}
        />
      );
    };

    const { rerender } = render(<TestHarness isActiveGameplay={true} />);
    await act(async () => {
      await controller.checkForUpdates(true);
    });

    // Banner shows gameplay-safe notice & "After Match" deferral option
    expect(screen.getByTestId('pwa-update-banner')).toBeTruthy();
    expect(screen.getByTestId('pwa-update-gameplay-notice')).toBeTruthy();
    expect(reloadFn).not.toHaveBeenCalled();

    // Player clicks "After Match" -> collapses to subtle pill, still does NOT reload mid-match
    fireEvent.click(screen.getByTestId('pwa-update-after-match-btn'));
    expect(screen.getByTestId('pwa-update-deferred-pill')).toBeTruthy();
    expect(reloadFn).not.toHaveBeenCalled();

    // Match ends / player returns to dashboard -> deferred update applies automatically
    rerender(<TestHarness isActiveGameplay={false} />);
    await act(async () => {
      await Promise.resolve();
    });
    expect(reloadFn).toHaveBeenCalledTimes(1);
  });

  it('recovers once from stale chunk errors, prevents reload loops, and ignores unrelated JS errors', () => {
    expect(isStaleChunkError(new Error('Failed to fetch dynamically imported module: /assets/Snake-abc.js'))).toBe(true);
    expect(isStaleChunkError(new Error('Importing a module script failed.'))).toBe(true);
    expect(isStaleChunkError({ name: 'ChunkLoadError', message: 'Loading chunk 4 failed' })).toBe(true);
    expect(isStaleChunkError(new TypeError('Cannot read properties of undefined'))).toBe(false);

    // Player room session key in sessionStorage must be preserved
    window.sessionStorage.setItem('pixel_afterglow_active_room', 'ROOM42');

    const reloadFn = vi.fn();
    const chunkErr = new Error('Failed to fetch dynamically imported module');

    // Non-chunk error never reloads
    const nonChunk = attemptStaleChunkRecovery(new Error('Validation error'), {
      nowMs: 1_000,
      reloadFn,
    });
    expect(nonChunk.attempted).toBe(false);
    expect(reloadFn).not.toHaveBeenCalled();

    // First stale-chunk error triggers a single safe reload
    const first = attemptStaleChunkRecovery(chunkErr, {
      nowMs: 1_000,
      reloadFn,
      buildId: 'build-100',
    });
    expect(first).toEqual({ attempted: true, reason: 'reloading' });
    expect(reloadFn).toHaveBeenCalledTimes(1);
    expect(window.sessionStorage.getItem('pixel_afterglow_active_room')).toBe('ROOM42');
    expect(window.sessionStorage.getItem(CHUNK_RECOVERY_STORAGE_KEY)).toBeTruthy();

    // Second stale-chunk error within cooldown is blocked (no infinite reload loop)
    const second = attemptStaleChunkRecovery(chunkErr, {
      nowMs: 1_000 + CHUNK_RECOVERY_COOLDOWN_MS - 5_000,
      reloadFn,
      buildId: 'build-100',
    });
    expect(second).toEqual({ attempted: false, reason: 'cooldown-active' });
    expect(reloadFn).toHaveBeenCalledTimes(1);

    // ChunkErrorBoundary renders a friendly manual recovery UI when auto-reload is in cooldown
    const consoleErrSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const BrokenLazyRoute: React.FC = () => {
      throw chunkErr;
    };
    render(
      <ChunkErrorBoundary>
        <BrokenLazyRoute />
      </ChunkErrorBoundary>
    );
    expect(screen.getByTestId('chunk-error-recovery-view')).toBeTruthy();
    expect(screen.getByTestId('chunk-error-reload-btn')).toBeTruthy();
    consoleErrSpy.mockRestore();
  });

  it('configures intentional Vercel cache headers for HTML, SW, version.json, and immutable hashed assets', () => {
    const raw = fs.readFileSync(path.resolve(process.cwd(), 'vercel.json'), 'utf8');
    const config = JSON.parse(raw) as {
      headers: Array<{ source: string; headers: Array<{ key: string; value: string }> }>;
    };
    const bySource = new Map(
      config.headers.map((entry) => [
        entry.source,
        entry.headers.find((h) => h.key.toLowerCase() === 'cache-control')?.value ?? '',
      ])
    );

    expect(bySource.get('/')).toContain('no-cache');
    expect(bySource.get('/index.html')).toContain('no-cache');
    expect(bySource.get('/sw.js')).toContain('no-cache');
    expect(bySource.get('/version.json')).toContain('no-cache');
    expect(bySource.get('/assets/(.*)')).toContain('immutable');
  });
});

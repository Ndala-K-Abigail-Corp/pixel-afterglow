/// <reference lib="webworker" />
/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { clientsClaim } from 'workbox-core';
import {
  precacheAndRoute,
  cleanupOutdatedCaches,
  matchPrecache,
} from 'workbox-precaching';
import { registerRoute } from 'workbox-routing';
import { CacheFirst, NetworkFirst, NetworkOnly } from 'workbox-strategies';
import { ExpirationPlugin } from 'workbox-expiration';
import { CacheableResponsePlugin } from 'workbox-cacheable-response';

declare const self: ServiceWorkerGlobalScope & {
  __WB_MANIFEST: Array<{ url: string; revision: string | null }>;
};

const HANDSHAKE_TIMEOUT_MS = 800;

/**
 * Pings open window clients to check whether any running tab has the managed
 * PWA update controller (which handles `SKIP_WAITING` and gameplay deferral).
 *
 * Legacy installed PWAs from before the prompt-based update manager will NOT
 * reply to this handshake; returning `false` lets the new SW call `skipWaiting()`
 * automatically so legacy installed PWAs never deadlock in `waiting`.
 */
async function hasManagedWindowClient(): Promise<boolean> {
  const windowClients = await self.clients.matchAll({
    type: 'window',
    includeUncontrolled: true,
  });

  if (windowClients.length === 0) {
    return false;
  }

  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (managed: boolean) => {
      if (settled) return;
      settled = true;
      resolve(managed);
    };

    const timer = setTimeout(() => finish(false), HANDSHAKE_TIMEOUT_MS);

    for (const client of windowClients) {
      try {
        const channel = new MessageChannel();
        channel.port1.onmessage = (event) => {
          if (event.data && event.data.managed === true) {
            clearTimeout(timer);
            finish(true);
          }
        };
        client.postMessage({ type: 'PWA_CLIENT_HANDSHAKE' }, [channel.port2]);
      } catch {
        // Ignore clients that cannot accept a message channel
      }
    }
  });
}

// 1. Register NetworkOnly for /version.json and NetworkFirst for HTML navigations
//    BEFORE precacheAndRoute() so Workbox matches them ahead of the Cache-First precache route!
registerRoute(
  ({ url }) => url.pathname === '/version.json',
  new NetworkOnly(),
  'GET'
);

const navigationStrategy = new NetworkFirst({
  cacheName: 'html-navigation-cache',
  networkTimeoutSeconds: 3,
  plugins: [
    new CacheableResponsePlugin({
      statuses: [200],
    }),
  ],
});

registerRoute(
  ({ request, url }) =>
    request.mode === 'navigate' &&
    !url.pathname.startsWith('/api/') &&
    url.pathname !== '/version.json',
  async (params) => {
    try {
      const response = await navigationStrategy.handle(params);
      if (response) return response;
    } catch {
      // Offline fallback below
    }
    const cachedIndex = await matchPrecache('/index.html');
    if (cachedIndex) return cachedIndex;
    const fallbackIndex = await matchPrecache('index.html');
    if (fallbackIndex) return fallbackIndex;
    return Response.error();
  },
  'GET'
);

// 2. Precache build manifest (hashed JS/CSS/icons/manifest/index.html) for instant offline assets
precacheAndRoute(self.__WB_MANIFEST);
cleanupOutdatedCaches();

// 3. Claim open clients immediately upon activation so `controllerchange` fires reliably
clientsClaim();

// 4. Controlled activation via SKIP_WAITING message from pwaUpdateManager
self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    void self.skipWaiting();
  }
});

// 5. Smart install: stay waiting for managed clients; auto-unstick legacy PWAs or zero-client installs
self.addEventListener('install', (event) => {
  event.waitUntil(
    hasManagedWindowClient()
      .then((managed) => {
        if (!managed) {
          return self.skipWaiting();
        }
        return undefined;
      })
      .catch(() => {
        // On error, fall back to staying in waiting rather than risking a mid-game swap
        return undefined;
      })
  );
});

// 6. Google Fonts runtime caching (preserved from existing PWA config)
registerRoute(
  /^https:\/\/fonts\.googleapis\.com\/.*/i,
  new CacheFirst({
    cacheName: 'google-fonts-cache',
    plugins: [
      new ExpirationPlugin({
        maxEntries: 10,
        maxAgeSeconds: 60 * 60 * 24 * 365,
      }),
      new CacheableResponsePlugin({
        statuses: [0, 200],
      }),
    ],
  }),
  'GET'
);

registerRoute(
  /^https:\/\/fonts\.gstatic\.com\/.*/i,
  new CacheFirst({
    cacheName: 'gstatic-fonts-cache',
    plugins: [
      new ExpirationPlugin({
        maxEntries: 10,
        maxAgeSeconds: 60 * 60 * 24 * 365,
      }),
      new CacheableResponsePlugin({
        statuses: [0, 200],
      }),
    ],
  }),
  'GET'
);

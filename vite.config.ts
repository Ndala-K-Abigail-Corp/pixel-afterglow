import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import path from 'path';
import { defineConfig, type Plugin } from 'vite';

const APP_VERSION = 'v2.2';

function createBuildMetadata() {
  const builtAt = new Date().toISOString();
  const commitSha = (process.env.VERCEL_GIT_COMMIT_SHA || '').trim().slice(0, 7);
  const compactStamp = builtAt.replace(/[-:T]/g, '').slice(0, 12);
  const buildId = commitSha ? `${compactStamp}-${commitSha}` : compactStamp;
  return { version: APP_VERSION, buildId, builtAt };
}

function emitVersionManifestPlugin(meta: {
  version: string;
  buildId: string;
  builtAt: string;
}): Plugin {
  return {
    name: 'pixel-afterglow-version-manifest',
    generateBundle() {
      this.emitFile({
        type: 'asset',
        fileName: 'version.json',
        source: JSON.stringify(meta, null, 2),
      });
    },
  };
}

export default defineConfig(({ command }) => {
  const buildMeta =
    command === 'build'
      ? createBuildMetadata()
      : { version: APP_VERSION, buildId: 'dev', builtAt: new Date().toISOString() };

  return {
    define: {
      __APP_VERSION__: JSON.stringify(buildMeta.version),
      __APP_BUILD_ID__: JSON.stringify(buildMeta.buildId),
      __APP_BUILT_AT__: JSON.stringify(buildMeta.builtAt),
    },
    plugins: [
      react(),
      tailwindcss(),
      emitVersionManifestPlugin(buildMeta),
      VitePWA({
        // Controlled activation: wait until the player or a safe transition activates
        // the new service worker so active multiplayer sessions never lose chunks mid-game.
        registerType: 'prompt',
        // Registered explicitly in src/logic/pwaUpdateManager.ts via virtual:pwa-register
        injectRegister: false,
        includeAssets: ['favicon.ico', 'apple-touch-icon.png', 'icon.svg'],
        manifest: {
          id: '/',
          name: 'Pixel Afterglow — Retro Browser Games',
          short_name: 'Afterglow',
          description: 'Old-school joy. New ways to play. Nostalgic browser gaming featuring Tic-Tac-Toe, Memory Match, and Neon Snake.',
          theme_color: '#171329',
          background_color: '#171329',
          display: 'standalone',
          start_url: '/',
          scope: '/',
          icons: [
            {
              src: '/pwa-192x192.png',
              sizes: '192x192',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: '/pwa-512x512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'any',
            },
            {
              src: '/pwa-maskable-512x512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'maskable',
            },
          ],
        },
        workbox: {
          globPatterns: ['**/*.{js,css,html,ico,png,svg,woff,woff2}'],
          globIgnores: ['**/version.json'],
          cleanupOutdatedCaches: true,
          navigateFallback: '/index.html',
          navigateFallbackDenylist: [/^\/api\//, /^\/version\.json$/],
          runtimeCaching: [
            {
              urlPattern: ({ url }) => url.pathname === '/version.json',
              handler: 'NetworkOnly',
            },
            {
              urlPattern: /^https:\/\/fonts\.googleapis\.com\/.*/i,
              handler: 'CacheFirst',
              options: {
                cacheName: 'google-fonts-cache',
                expiration: {
                  maxEntries: 10,
                  maxAgeSeconds: 60 * 60 * 24 * 365, // 1 year
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
            {
              urlPattern: /^https:\/\/fonts\.gstatic\.com\/.*/i,
              handler: 'CacheFirst',
              options: {
                cacheName: 'gstatic-fonts-cache',
                expiration: {
                  maxEntries: 10,
                  maxAgeSeconds: 60 * 60 * 24 * 365, // 1 year
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
          ],
        },
        devOptions: {
          enabled: false,
        },
      }),
    ],
    resolve: {
      alias: {
        '@': path.resolve(import.meta.dirname || '.', '.'),
      },
    },
    build: {
      rollupOptions: {
        output: {
          manualChunks(id) {
            if (!id.includes('node_modules')) return undefined;
            if (id.includes('firebase') || id.includes('@firebase')) return 'vendor-firebase';
            if (id.includes('react-dom') || id.includes('/react/') || id.includes('\\react\\') || id.includes('scheduler')) {
              return 'vendor-react';
            }
            if (id.includes('motion') || id.includes('framer-motion')) return 'vendor-motion';
            if (id.includes('lucide-react')) return 'vendor-icons';
            if (id.includes('zod')) return 'vendor-validation';
            return undefined;
          },
        },
      },
    },
    server: {
      // Allow Firebase Auth Google Sign-In popups without COOP blocking window.closed / window.close
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
      },
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modify—file watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      // Disable file watching when DISABLE_HMR is true to save CPU during agent edits.
      watch: process.env.DISABLE_HMR === 'true' ? null : {},
    },
    preview: {
      headers: {
        'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
      },
    },
  };
});

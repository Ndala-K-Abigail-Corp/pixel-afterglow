/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

export interface AppVersionInfo {
  version: string;
  buildId: string;
  builtAt: string;
  displayLabel: string;
}

export interface RemoteVersionManifest {
  version: string;
  buildId: string;
  builtAt: string;
}

/**
 * Returns the lightweight non-sensitive build identifier injected at build time.
 */
export function getAppVersionInfo(): AppVersionInfo {
  const version = typeof __APP_VERSION__ !== 'undefined' ? __APP_VERSION__ : 'v2.2';
  const buildId = typeof __APP_BUILD_ID__ !== 'undefined' ? __APP_BUILD_ID__ : 'dev';
  const builtAt = typeof __APP_BUILT_AT__ !== 'undefined' ? __APP_BUILT_AT__ : '';
  const displayLabel = buildId && buildId !== 'dev' ? `${version} (${buildId})` : `${version} (dev)`;
  return { version, buildId, builtAt, displayLabel };
}

/**
 * Returns true if the remote deployment build ID is genuinely newer/different
 * from the currently running production build. Never flags dev builds.
 */
export function isRemoteVersionNewer(currentBuildId: string, remoteBuildId: string): boolean {
  if (!currentBuildId || !remoteBuildId) return false;
  if (currentBuildId === 'dev' || remoteBuildId === 'dev') return false;
  return currentBuildId.trim() !== remoteBuildId.trim();
}

/**
 * Fetches `/version.json` bypassing HTTP & service-worker caches to detect new deployments
 * reliably for returning users or when browser SW update checks are throttled.
 */
export async function fetchLatestRemoteVersion(
  fetchImpl: typeof fetch = fetch
): Promise<RemoteVersionManifest | null> {
  if (typeof fetchImpl !== 'function') return null;
  try {
    const response = await fetchImpl(`/version.json?t=${Date.now()}`, {
      cache: 'no-store',
      headers: {
        'Cache-Control': 'no-cache',
      },
    });
    if (!response.ok) return null;
    const data = (await response.json()) as Partial<RemoteVersionManifest> | null;
    if (!data || typeof data.buildId !== 'string' || !data.buildId.trim()) {
      return null;
    }
    return {
      version: typeof data.version === 'string' ? data.version : '',
      buildId: data.buildId.trim(),
      builtAt: typeof data.builtAt === 'string' ? data.builtAt : '',
    };
  } catch {
    // Offline or network error — fail silently without disturbing offline play
    return null;
  }
}

/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import { useEffect, useMemo, useState } from 'react';
import { fetchPublicPlayerProfile } from '../logic/publicProfiles';
import { isFirebaseConfigured } from '../lib/firebase';

export interface PlayerLevelBadgeInfo {
  level: number;
  title: string;
}

/**
 * Shared in-memory cache of public Arcade Level projections keyed by UID.
 * Prevents duplicate Firestore reads when the same player appears across
 * waiting rooms, scoreboards, and results overlays.
 */
const levelBadgeCache = new Map<string, PlayerLevelBadgeInfo | null>();
const inFlightRequests = new Map<string, Promise<PlayerLevelBadgeInfo | null>>();

export function setCachedPlayerLevelBadge(
  uid: string,
  info: PlayerLevelBadgeInfo | null
): void {
  if (!uid) return;
  levelBadgeCache.set(uid, info);
}

export function clearPlayerLevelBadgeCache(): void {
  levelBadgeCache.clear();
  inFlightRequests.clear();
}

async function resolvePlayerLevelBadge(uid: string): Promise<PlayerLevelBadgeInfo | null> {
  if (levelBadgeCache.has(uid)) {
    return levelBadgeCache.get(uid) ?? null;
  }
  const existing = inFlightRequests.get(uid);
  if (existing) {
    return existing;
  }

  const promise = (async () => {
    if (!isFirebaseConfigured()) {
      return null;
    }
    try {
      const pub = await fetchPublicPlayerProfile(uid);
      if (pub && typeof pub.arcadeLevel === 'number' && pub.arcadeLevel >= 1) {
        const info: PlayerLevelBadgeInfo = {
          level: Math.floor(pub.arcadeLevel),
          title: pub.arcadeLevelTitle || `Level ${Math.floor(pub.arcadeLevel)}`,
        };
        levelBadgeCache.set(uid, info);
        return info;
      }
      levelBadgeCache.set(uid, null);
      return null;
    } catch {
      return null;
    } finally {
      inFlightRequests.delete(uid);
    }
  })();

  inFlightRequests.set(uid, promise);
  return promise;
}

/**
 * Resolves authoritative Arcade Level badges for a list of multiplayer participant UIDs
 * using the public projection `publicProfiles/{uid}` with shared in-memory caching.
 * Returns `null` for anonymous players or players without a public profile (never fabricates a level).
 */
export function usePlayerLevelBadges(
  uids: ReadonlyArray<string>
): Record<string, PlayerLevelBadgeInfo | null> {
  const uniqueKey = useMemo(() => {
    const clean = Array.from(new Set(uids.filter((id) => typeof id === 'string' && id.length > 0)));
    clean.sort();
    return clean.join('|');
  }, [uids]);

  const [badges, setBadges] = useState<Record<string, PlayerLevelBadgeInfo | null>>(() => {
    const initial: Record<string, PlayerLevelBadgeInfo | null> = {};
    if (!uniqueKey) return initial;
    for (const id of uniqueKey.split('|')) {
      if (levelBadgeCache.has(id)) {
        initial[id] = levelBadgeCache.get(id) ?? null;
      }
    }
    return initial;
  });

  useEffect(() => {
    if (!uniqueKey) {
      setBadges({});
      return;
    }

    const ids = uniqueKey.split('|');
    let cancelled = false;

    const cachedSnapshot: Record<string, PlayerLevelBadgeInfo | null> = {};
    const missing: string[] = [];
    for (const id of ids) {
      if (levelBadgeCache.has(id)) {
        cachedSnapshot[id] = levelBadgeCache.get(id) ?? null;
      } else {
        missing.push(id);
      }
    }

    if (Object.keys(cachedSnapshot).length > 0) {
      setBadges((prev) => ({ ...prev, ...cachedSnapshot }));
    }

    if (missing.length === 0) return;

    void Promise.all(
      missing.map(async (id) => [id, await resolvePlayerLevelBadge(id)] as const)
    ).then((entries) => {
      if (cancelled) return;
      setBadges((prev) => {
        const next = { ...prev };
        for (const [id, info] of entries) {
          next[id] = info;
        }
        return next;
      });
    });

    return () => {
      cancelled = true;
    };
  }, [uniqueKey]);

  return badges;
}

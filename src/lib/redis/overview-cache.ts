import { resolveSystemTimezone } from "@/lib/utils/timezone";
import {
  getOverviewMetricsWithComparison,
  type OverviewMetricsWithComparison,
} from "@/repository/overview";
import { buildOverviewCacheKey } from "@/types/dashboard-cache";
import { createRedisReadCache } from "./read-cache";

const cache = createRedisReadCache<OverviewMetricsWithComparison>({
  name: "overview",
  ttlSeconds: 10,
  lockSeconds: 5,
});

function overviewScope(userId?: number): string {
  return userId !== undefined ? `overview:user:${userId}` : "overview:global";
}

/**
 * Get overview metrics with Redis caching (10s TTL) and coalesced cold reads.
 */
export async function getOverviewWithCache(
  userId?: number
): Promise<OverviewMetricsWithComparison> {
  const timezone = await resolveSystemTimezone();
  const cacheKey =
    userId !== undefined
      ? buildOverviewCacheKey("user", userId, timezone)
      : buildOverviewCacheKey("global", timezone);
  return cache.get(cacheKey, () => getOverviewMetricsWithComparison(userId), [
    overviewScope(userId),
  ]);
}

/** Invalidate a user or the global scope across all timezones. */
export async function invalidateOverviewCache(userId?: number): Promise<void> {
  const scope = overviewScope(userId);
  await cache.invalidate([scope], async (redis) => {
    await redis.del(scope); // Pre-timezone legacy key.
  });
}

export async function invalidateAllOverviewCaches(): Promise<void> {
  await cache.invalidate();
}

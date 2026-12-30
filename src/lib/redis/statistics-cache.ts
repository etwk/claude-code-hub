import { resolveSystemTimezone } from "@/lib/utils/timezone";
import {
  getKeyStatisticsFromDB,
  getMixedStatisticsFromDB,
  getUserStatisticsFromDB,
} from "@/repository/statistics";
import { buildStatisticsCacheKey } from "@/types/dashboard-cache";
import type { DatabaseKeyStatRow, DatabaseStatRow, TimeRange } from "@/types/statistics";
import { createRedisReadCache } from "./read-cache";
import { scanPattern } from "./scan-helper";

type MixedStatisticsResult = {
  ownKeys: DatabaseKeyStatRow[];
  othersAggregate: DatabaseStatRow[];
};

type StatisticsCacheData = DatabaseStatRow[] | DatabaseKeyStatRow[] | MixedStatisticsResult;

const cache = createRedisReadCache<StatisticsCacheData>({
  name: "statistics",
  ttlSeconds: 30,
  lockSeconds: 5,
});

function statisticsScope(userId?: number): string {
  return `statistics:scope:${userId ?? "global"}`;
}

async function queryDatabase(
  timeRange: TimeRange,
  mode: "users" | "keys" | "mixed",
  timezone: string,
  userId?: number
): Promise<StatisticsCacheData> {
  if ((mode === "keys" || mode === "mixed") && userId === undefined) {
    throw new Error(`queryDatabase: userId required for mode="${mode}"`);
  }
  switch (mode) {
    case "users":
      return await getUserStatisticsFromDB(timeRange, timezone);
    case "keys":
      return await getKeyStatisticsFromDB(userId!, timeRange, timezone);
    case "mixed":
      return await getMixedStatisticsFromDB(userId!, timeRange, timezone);
  }
}

/** Statistics data with Redis caching (30s TTL) and coalesced cold reads. */
export async function getStatisticsWithCache(
  timeRange: TimeRange,
  mode: "users" | "keys" | "mixed",
  userId?: number
): Promise<StatisticsCacheData> {
  const timezone = await resolveSystemTimezone();
  const cacheKey = buildStatisticsCacheKey(timeRange, mode, userId, timezone);
  const scope = statisticsScope(userId);
  return cache.get(cacheKey, () => queryDatabase(timeRange, mode, timezone, userId), [
    scope,
    `${scope}:${timeRange}`,
  ]);
}

/** Invalidate the selected scope, optionally restricted to one time range. */
export async function invalidateStatisticsCache(
  timeRange?: TimeRange,
  userId?: number
): Promise<void> {
  const scope = statisticsScope(userId);
  const legacyScope = userId ?? "global";
  await cache.invalidate([timeRange ? `${scope}:${timeRange}` : scope], async (redis) => {
    const legacyKeys = timeRange
      ? ["users", "keys", "mixed"].map((mode) => `statistics:${timeRange}:${mode}:${legacyScope}`)
      : await scanPattern(redis, `statistics:*:*:${legacyScope}`);
    if (legacyKeys.length > 0) await redis.del(...legacyKeys);
  });
}

export async function invalidateAllStatisticsCaches(): Promise<void> {
  await cache.invalidate();
}

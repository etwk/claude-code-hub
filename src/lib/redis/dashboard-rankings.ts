import { formatInTimeZone } from "date-fns-tz";
import { resolveSystemTimezone } from "@/lib/utils/timezone";
import { type DashboardRankingsData, findDashboardRankings } from "@/repository/leaderboard";
import type { BillingModelSource } from "@/types/system-config";
import { createRedisReadCache } from "./read-cache";

const cache = createRedisReadCache<DashboardRankingsData>({
  name: "leaderboard",
  ttlSeconds: 60,
  lockSeconds: 10,
});

export async function getDashboardRankings(source: BillingModelSource) {
  const timezone = await resolveSystemTimezone();
  const day = formatInTimeZone(new Date(), timezone, "yyyy-MM-dd");
  // Currency formatting stays in the client. The model grouping depends on the billing source.
  const key = `leaderboard:summary:v1:daily:${day}:tz:${timezone}:${source}`;
  return cache.get(key, () => findDashboardRankings(timezone, source), [
    "leaderboard:summary:daily",
  ]);
}

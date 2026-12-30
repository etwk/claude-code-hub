import type Redis from "ioredis";
import { beforeEach, expect, it, vi } from "vitest";
import { getRedisClient } from "@/lib/redis/client";
import {
  getLeaderboardWithCache,
  invalidateAllLeaderboardCaches,
  invalidateLeaderboardCache,
} from "@/lib/redis/leaderboard-cache";
import { createRedisReadCache } from "@/lib/redis/read-cache";
import { resolveSystemTimezone } from "@/lib/utils/timezone";
import type * as LeaderboardRepository from "@/repository/leaderboard";
import { findDailyUserCacheHitRateLeaderboard } from "@/repository/leaderboard";

vi.mock("@/lib/redis/client", () => ({ getRedisClient: vi.fn() }));
vi.mock("@/lib/utils/timezone", () => ({ resolveSystemTimezone: vi.fn() }));
vi.mock("@/repository/leaderboard", async (importOriginal) => ({
  ...(await importOriginal<typeof LeaderboardRepository>()),
  findDailyUserCacheHitRateLeaderboard: vi.fn(),
}));

const rows = [
  {
    userId: 1,
    userName: "alice",
    totalRequests: 12,
    totalCost: 1.23,
    cacheReadTokens: 456,
    cacheCreationCost: 0.45,
    totalInputTokens: 789,
    totalTokens: 789,
    cacheHitRate: 0.577,
  },
];

beforeEach(() => {
  vi.mocked(resolveSystemTimezone).mockResolvedValue("UTC");
  vi.mocked(getRedisClient).mockReturnValue(null);
});

it("keeps canonical filters, local day bucket, value shape and 60s TTL", async () => {
  vi.useFakeTimers();
  try {
    vi.setSystemTime(new Date("2026-04-13T23:00:00Z"));
    vi.mocked(resolveSystemTimezone).mockResolvedValue("Asia/Shanghai");
    const evalCommand = vi.fn().mockResolvedValueOnce(["owner", "lease"]).mockResolvedValueOnce(1);
    vi.mocked(getRedisClient).mockReturnValue({ eval: evalCommand } as unknown as Redis);
    vi.mocked(findDailyUserCacheHitRateLeaderboard).mockResolvedValueOnce(rows);

    const result = await getLeaderboardWithCache("daily", "USD", "userCacheHitRate", undefined, {
      userTags: ["vip", "team-a"],
      userGroups: ["group-1"],
      includeModelStats: true,
    });

    expect(result).toEqual(rows);
    expect(findDailyUserCacheHitRateLeaderboard).toHaveBeenCalledExactlyOnceWith(
      { userTags: ["vip", "team-a"], userGroups: ["group-1"] },
      true
    );
    expect(evalCommand.mock.calls[1]?.[2]).toBe(
      "leaderboard:v4:userCacheHitRate:daily:2026-04-14:tz:Asia/Shanghai:USD:includeModelStats:tags:team-a,vip:groups:group-1"
    );
    expect(evalCommand.mock.calls[1]?.slice(-2)).toEqual([60, JSON.stringify(rows)]);
  } finally {
    vi.useRealTimers();
  }
});

it("coalesces equivalent filter order but keeps distinct filters apart during downtime", async () => {
  const first = Promise.withResolvers<typeof rows>();
  const otherRows = [{ ...rows[0]!, userName: "bob" }];
  vi.mocked(findDailyUserCacheHitRateLeaderboard)
    .mockReturnValueOnce(first.promise)
    .mockResolvedValue(otherRows);

  const read = (userTags: string[]) =>
    getLeaderboardWithCache("daily", "USD", "userCacheHitRate", undefined, { userTags });
  const identical = Promise.all([read(["vip", "team"]), read(["team", "vip"])]);
  await expect(read(["other"])).resolves.toEqual(otherRows);
  first.resolve(rows);
  await expect(identical).resolves.toEqual([rows, rows]);
  expect(vi.mocked(findDailyUserCacheHitRateLeaderboard).mock.calls).toEqual([
    [{ userTags: ["vip", "team"], userGroups: undefined }, undefined],
    [{ userTags: ["other"], userGroups: undefined }, undefined],
  ]);
});

it.each(["user", "provider", "model", "all"] as const)(
  "invalidates the daily summary's separate instance for %s",
  async (scope) => {
    const summary = createRedisReadCache<string>({
      name: "leaderboard",
      ttlSeconds: 60,
      lockSeconds: 10,
    });
    const original = Promise.withResolvers<string>();
    const replacement = Promise.withResolvers<string>();
    const load = vi
      .fn()
      .mockReturnValueOnce(original.promise)
      .mockReturnValueOnce(replacement.promise);
    const key = "leaderboard:summary:v1:daily:date:tz:UTC:original";
    const scopes = ["leaderboard:summary:daily"];
    const pending = summary.get(key, load, scopes);
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));

    await invalidateLeaderboardCache("daily", "USD", "user", undefined, { userTags: ["vip"] });
    expect(summary.get(key, load, scopes)).toBe(pending);
    if (scope === "all") await invalidateAllLeaderboardCaches();
    else
      await invalidateLeaderboardCache("daily", "USD", scope, undefined, {
        includeModelStats: true,
      });
    const fresh = summary.get(key, load, scopes);
    original.resolve("old");
    await expect(pending).resolves.toBe("old");
    expect(summary.get(key, load, scopes)).toBe(fresh);
    replacement.resolve("fresh");
    await expect(fresh).resolves.toBe("fresh");
    expect(load).toHaveBeenCalledTimes(2);
  }
);

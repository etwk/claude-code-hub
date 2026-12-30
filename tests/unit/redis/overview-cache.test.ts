import type Redis from "ioredis";
import { beforeEach, expect, it, vi } from "vitest";
import { getRedisClient } from "@/lib/redis/client";
import { getOverviewWithCache, invalidateOverviewCache } from "@/lib/redis/overview-cache";
import { resolveSystemTimezone } from "@/lib/utils/timezone";
import { getOverviewMetricsWithComparison } from "@/repository/overview";

vi.mock("@/lib/redis/client", () => ({ getRedisClient: vi.fn() }));
vi.mock("@/lib/utils/timezone", () => ({ resolveSystemTimezone: vi.fn() }));
vi.mock("@/repository/overview", () => ({ getOverviewMetricsWithComparison: vi.fn() }));

const data = {
  todayRequests: 100,
  todayCost: 12.34,
  avgResponseTime: 210,
  todayErrorRate: 1.25,
  yesterdaySamePeriodRequests: 80,
  yesterdaySamePeriodCost: 10.1,
  yesterdaySamePeriodAvgResponseTime: 230,
  recentMinuteRequests: 3,
};

beforeEach(() => {
  vi.mocked(resolveSystemTimezone).mockResolvedValue("UTC");
  vi.mocked(getRedisClient).mockReturnValue(null);
});

it("keeps the existing overview cache key, 10s TTL and raw JSON value", async () => {
  const key = "overview:user:42:tz:UTC";
  const evalCommand = vi.fn().mockResolvedValueOnce(["owner", "lease"]).mockResolvedValueOnce(1);
  vi.mocked(getRedisClient).mockReturnValue({ eval: evalCommand } as unknown as Redis);
  vi.mocked(getOverviewMetricsWithComparison).mockResolvedValueOnce(data);

  await expect(getOverviewWithCache(42)).resolves.toEqual(data);
  expect(getOverviewMetricsWithComparison).toHaveBeenCalledExactlyOnceWith(42);
  expect(evalCommand.mock.calls[1]?.[2]).toBe(key);
  expect(evalCommand.mock.calls[1]?.slice(-2)).toEqual([10, JSON.stringify(data)]);

  evalCommand.mockResolvedValueOnce(["hit", JSON.stringify(data)]);
  await expect(getOverviewWithCache(42)).resolves.toEqual(data);
  expect(getOverviewMetricsWithComparison).toHaveBeenCalledTimes(1);
});

it("coalesces identical misses but not different users, global scope or timezones during downtime", async () => {
  vi.mocked(resolveSystemTimezone)
    .mockResolvedValueOnce("UTC")
    .mockResolvedValueOnce("UTC")
    .mockResolvedValueOnce("America/Toronto")
    .mockResolvedValueOnce("UTC")
    .mockResolvedValueOnce("UTC");
  const db = Promise.withResolvers<typeof data>();
  vi.mocked(getOverviewMetricsWithComparison).mockReturnValue(db.promise);

  const results = Promise.all([
    getOverviewWithCache(42),
    getOverviewWithCache(42),
    getOverviewWithCache(42),
    getOverviewWithCache(43),
    getOverviewWithCache(),
  ]);
  await vi.waitFor(() => expect(getOverviewMetricsWithComparison).toHaveBeenCalledTimes(4));
  expect(vi.mocked(getOverviewMetricsWithComparison).mock.calls).toEqual([
    [42],
    [42],
    [43],
    [undefined],
  ]);
  db.resolve(data);
  await expect(results).resolves.toEqual(Array(5).fill(data));
});

it("does not join an invalidated in-flight user read, even without Redis", async () => {
  const old = Promise.withResolvers<typeof data>();
  const fresh = { ...data, todayRequests: 200 };
  vi.mocked(getOverviewMetricsWithComparison)
    .mockReturnValueOnce(old.promise)
    .mockResolvedValueOnce(fresh);
  const earlier = getOverviewWithCache(42);
  await vi.waitFor(() => expect(getOverviewMetricsWithComparison).toHaveBeenCalledTimes(1));

  await invalidateOverviewCache(42);
  await expect(getOverviewWithCache(42)).resolves.toEqual(fresh);
  old.resolve(data);
  await expect(earlier).resolves.toEqual(data);
  expect(getOverviewMetricsWithComparison).toHaveBeenCalledTimes(2);
});

it("removes the legacy overview entry without deleting any timezone leases", async () => {
  const del = vi.fn();
  vi.mocked(getRedisClient).mockReturnValue({ eval: vi.fn(), del } as unknown as Redis);
  await invalidateOverviewCache(42);
  expect(del).toHaveBeenCalledExactlyOnceWith("overview:user:42");
});

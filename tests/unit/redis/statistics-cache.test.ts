import type Redis from "ioredis";
import { beforeEach, expect, it, vi } from "vitest";
import { getRedisClient } from "@/lib/redis/client";
import { getStatisticsWithCache, invalidateStatisticsCache } from "@/lib/redis/statistics-cache";
import { resolveSystemTimezone } from "@/lib/utils/timezone";
import {
  getKeyStatisticsFromDB,
  getMixedStatisticsFromDB,
  getUserStatisticsFromDB,
} from "@/repository/statistics";

vi.mock("@/lib/redis/client", () => ({ getRedisClient: vi.fn() }));
vi.mock("@/lib/utils/timezone", () => ({ resolveSystemTimezone: vi.fn() }));
vi.mock("@/repository/statistics", () => ({
  getUserStatisticsFromDB: vi.fn(),
  getKeyStatisticsFromDB: vi.fn(),
  getMixedStatisticsFromDB: vi.fn(),
}));

const userStats = [
  { user_id: 1, user_name: "alice", date: "2026-02-19", api_calls: 10, total_cost: "1.23" },
];
const keyStats = [
  { key_id: 100, key_name: "test-key", date: "2026-02-19", api_calls: 6, total_cost: "0.56" },
];

beforeEach(() => {
  vi.mocked(resolveSystemTimezone).mockResolvedValue("UTC");
  vi.mocked(getRedisClient).mockReturnValue(null);
});

it("preserves statistics query arguments and mode-specific shapes without Redis", async () => {
  const mixed = { ownKeys: keyStats, othersAggregate: userStats };
  vi.mocked(getUserStatisticsFromDB).mockResolvedValueOnce(userStats);
  vi.mocked(getKeyStatisticsFromDB).mockResolvedValueOnce(keyStats);
  vi.mocked(getMixedStatisticsFromDB).mockResolvedValueOnce(mixed);
  vi.mocked(resolveSystemTimezone).mockResolvedValue("Asia/Shanghai");

  await expect(getStatisticsWithCache("today", "users")).resolves.toEqual(userStats);
  await expect(getStatisticsWithCache("7days", "keys", 42)).resolves.toEqual(keyStats);
  await expect(getStatisticsWithCache("today", "mixed", 42)).resolves.toEqual(mixed);
  expect(getUserStatisticsFromDB).toHaveBeenCalledExactlyOnceWith("today", "Asia/Shanghai");
  expect(getKeyStatisticsFromDB).toHaveBeenCalledExactlyOnceWith(42, "7days", "Asia/Shanghai");
  expect(getMixedStatisticsFromDB).toHaveBeenCalledExactlyOnceWith(42, "today", "Asia/Shanghai");
  await expect(getStatisticsWithCache("today", "keys")).rejects.toThrow("userId required");
});

it("preserves the statistics payload key, TTL and JSON", async () => {
  const evalCommand = vi.fn().mockResolvedValueOnce(["owner", "lease"]).mockResolvedValueOnce(1);
  vi.mocked(getRedisClient).mockReturnValue({ eval: evalCommand } as unknown as Redis);
  vi.mocked(getKeyStatisticsFromDB).mockResolvedValueOnce(keyStats);

  await expect(getStatisticsWithCache("7days", "keys", 42)).resolves.toEqual(keyStats);
  expect(evalCommand.mock.calls[1]?.[2]).toBe("statistics:7days:keys:42:tz:UTC");
  expect(evalCommand.mock.calls[1]?.slice(-2)).toEqual([30, JSON.stringify(keyStats)]);
});

it("detaches only the requested user and time range, across modes and timezones", async () => {
  const old = Promise.withResolvers<typeof keyStats>();
  const updated = [{ ...keyStats[0]!, api_calls: 20 }];
  vi.mocked(getKeyStatisticsFromDB)
    .mockReturnValueOnce(old.promise)
    .mockReturnValueOnce(old.promise)
    .mockReturnValueOnce(old.promise)
    .mockReturnValueOnce(old.promise)
    .mockResolvedValue(updated);
  vi.mocked(getMixedStatisticsFromDB)
    .mockReturnValueOnce(old.promise.then((rows) => ({ ownKeys: rows, othersAggregate: [] })))
    .mockResolvedValue({ ownKeys: updated, othersAggregate: [] });
  vi.mocked(resolveSystemTimezone).mockResolvedValueOnce("Europe/London");

  const preInvalidation = Promise.all([
    getStatisticsWithCache("today", "keys", 42),
    getStatisticsWithCache("today", "keys", 42),
    getStatisticsWithCache("today", "mixed", 42),
    getStatisticsWithCache("7days", "keys", 42),
    getStatisticsWithCache("today", "keys", 43),
  ]);
  await vi.waitFor(() => expect(getKeyStatisticsFromDB).toHaveBeenCalledTimes(4));
  await invalidateStatisticsCache("today", 42);

  vi.mocked(resolveSystemTimezone).mockResolvedValueOnce("Europe/London");
  await expect(getStatisticsWithCache("today", "keys", 42)).resolves.toEqual(updated);
  await expect(getStatisticsWithCache("today", "keys", 42)).resolves.toEqual(updated);
  await expect(getStatisticsWithCache("today", "mixed", 42)).resolves.toEqual({
    ownKeys: updated,
    othersAggregate: [],
  });
  const unrelated = Promise.all([
    getStatisticsWithCache("7days", "keys", 42),
    getStatisticsWithCache("today", "keys", 43),
  ]);
  old.resolve(keyStats);
  await expect(unrelated).resolves.toEqual([keyStats, keyStats]);
  await preInvalidation;
  expect(getKeyStatisticsFromDB).toHaveBeenCalledTimes(6);
  expect(getMixedStatisticsFromDB).toHaveBeenCalledTimes(2);
});

it("removes all pre-timezone statistics keys for the requested range and user", async () => {
  const del = vi.fn();
  vi.mocked(getRedisClient).mockReturnValue({ eval: vi.fn(), del } as unknown as Redis);
  await invalidateStatisticsCache("today", 42);
  expect(del).toHaveBeenCalledExactlyOnceWith(
    "statistics:today:users:42",
    "statistics:today:keys:42",
    "statistics:today:mixed:42"
  );
});

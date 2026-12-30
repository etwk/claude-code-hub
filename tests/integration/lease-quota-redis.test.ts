import { once } from "node:events";
import type Redis from "ioredis";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import { ProxyRateLimitGuard } from "@/app/v1/_lib/proxy/rate-limit-guard";
import type { ProxySession } from "@/app/v1/_lib/proxy/session";
import {
  type BudgetLease,
  buildLeaseKey,
  deserializeLease,
  serializeLease,
} from "@/lib/rate-limit/lease";
import { type DecrementLeaseBudgetResult, LeaseService } from "@/lib/rate-limit/lease-service";
import { RateLimitService } from "@/lib/rate-limit/service";
import { closeRedis, getRedisClient } from "@/lib/redis/client";
import { sumKeyCostInTimeRange, sumUserCostInTimeRange } from "@/repository/statistics";

vi.mock("@/repository/statistics", () => ({
  sumKeyCostInTimeRange: vi.fn(),
  sumUserCostInTimeRange: vi.fn(),
}));
vi.mock("@/lib/config/system-settings-cache", () => ({
  getCachedSystemSettings: async () => ({ quotaDbRefreshIntervalSeconds: 30 }),
}));
vi.mock("@/lib/utils/timezone", () => ({ resolveSystemTimezone: async () => "UTC" }));
vi.mock("@/lib/session-manager", () => ({ SessionManager: {} }));

const run = describe.skipIf(!process.env.REDIS_URL);
const disabledLimits = {
  limit_5h_usd: null,
  limit_daily_usd: 0,
  limit_weekly_usd: -1,
  limit_monthly_usd: null,
};

run("key/user quota lease reads against Redis", () => {
  let redis: Redis;
  const touched = new Set<string>();
  const keyId = 700_000_000 + Math.floor(Math.random() * 100_000_000);
  const userId = keyId + 1;
  const makeEntity = (id: number, fiveHours: "fixed" | "rolling", daily: "fixed" | "rolling") => ({
    id,
    limits: {
      limit_5h_usd: 10,
      limit_5h_reset_mode: fiveHours,
      limit_daily_usd: 10,
      daily_reset_mode: daily,
      daily_reset_time: "08:30",
      limit_weekly_usd: 10,
      limit_monthly_usd: 10,
    },
  });
  const key = makeEntity(keyId, "fixed", "fixed");
  const user = makeEntity(userId, "rolling", "rolling");
  const windows = ["5h", "daily", "weekly", "monthly"] as const;
  const leases: BudgetLease[] = windows.flatMap((window, index) =>
    (["key", "user"] as const).map((entityType, offset) => ({
      entityType,
      entityId: entityType === "key" ? keyId : userId,
      window,
      resetMode:
        entityType === "user" && (window === "5h" || window === "daily") ? "rolling" : "fixed",
      resetTime: window === "daily" ? "08:30" : "00:00",
      snapshotAtMs: 0,
      currentUsage: index * 2 + offset + 1,
      limitAmount: 10,
      remainingBudget: 0.5,
      ttlSeconds: 120,
    }))
  );
  const leaseKeys = leases.map(({ entityType, entityId, window, resetMode }) =>
    buildLeaseKey(entityType, entityId, window, resetMode)
  );

  async function seed(index: number, overrides?: Partial<BudgetLease>) {
    const lease = { ...leases[index], snapshotAtMs: Date.now(), ...overrides };
    await redis.set(leaseKeys[index], serializeLease(lease), "EX", 120);
  }

  async function checkInLegacyOrder() {
    for (const { entityType, entityId, window } of leases) {
      const config = entityType === "key" ? key : user;
      const result = await RateLimitService.checkCostLimitsWithLease(entityId, entityType, {
        ...config.limits,
        ...disabledLimits,
        [`limit_${window}_usd`]: config.limits[`limit_${window}_usd`],
      });
      if (!result.allowed) return { ...result, entityType, window };
    }
    return { allowed: true };
  }

  beforeAll(async () => {
    const client = getRedisClient({ allowWhenRateLimitDisabled: true });
    if (!client) throw new Error("Redis client unavailable");
    if (client.status !== "ready") {
      await once(client, "ready", { signal: AbortSignal.timeout(5_000) });
    }
    redis = client;
    expect(await redis.ping()).toBe("PONG");
  });

  beforeEach(() => {
    vi.stubEnv("ENABLE_RATE_LIMIT", "true");
    vi.mocked(sumKeyCostInTimeRange).mockResolvedValue(0);
    vi.mocked(sumUserCostInTimeRange).mockResolvedValue(0);
    for (const leaseKey of leaseKeys) touched.add(leaseKey);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    if (touched.size > 0) {
      await redis.del(...touched);
      touched.clear();
    }
  });

  afterAll(closeRedis);

  test("uses one read/reply for eight warm leases, with no writes, and matches legacy rejection order", async () => {
    await Promise.all(leases.map((_, index) => seed(index)));
    const send = vi.spyOn(redis, "sendCommand");
    expect(await checkInLegacyOrder()).toEqual({ allowed: true });
    expect(send.mock.calls.map(([command]) => [command.name, ...command.args])).toEqual(
      leaseKeys.map((leaseKey) => ["get", leaseKey])
    );

    send.mockClear();
    expect(await RateLimitService.checkKeyUserCostLimitsWithLease(key, user)).toEqual({
      allowed: true,
    });
    expect(send.mock.calls.map(([command]) => [command.name, ...command.args])).toEqual([
      ["mget", ...leaseKeys],
    ]);

    // Repeatedly exhaust the next-earlier quota, leaving all later failures in place.
    for (let index = leases.length - 1; index >= 0; index -= 1) {
      await seed(index, { remainingBudget: 0 });
      const { entityType, window } = leases[index];
      const legacy = await checkInLegacyOrder();
      expect(legacy).toMatchObject({ allowed: false, entityType, window });
      expect(await RateLimitService.checkKeyUserCostLimitsWithLease(key, user)).toEqual(legacy);
    }
    expect(sumKeyCostInTimeRange).not.toHaveBeenCalled();
    expect(sumUserCostInTimeRange).not.toHaveBeenCalled();
  });

  test("the proxy guard reports the user daily rejection before the key weekly rejection", async () => {
    vi.stubEnv("VIDEO_PROVIDER_ID", "");
    vi.stubEnv("MUSIC_PROVIDER_ID", "");
    await seed(3, { remainingBudget: 0 });
    await seed(4, { remainingBudget: 0 });
    const user = { id: userId, dailyQuota: 10, dailyResetMode: "rolling" };
    const session = {
      sessionId: "quota-check",
      authState: { user, key: { id: keyId, limitWeeklyUsd: 10 } },
    } as unknown as ProxySession;

    await expect(ProxyRateLimitGuard.ensure(session)).rejects.toMatchObject({
      limitType: "daily_quota",
      currentUsage: 4,
      limitValue: 10,
      resetTime: null,
    });
    user.dailyQuota = 0;
    await expect(ProxyRateLimitGuard.ensure(session)).rejects.toMatchObject({
      limitType: "usd_weekly",
      currentUsage: 5,
      limitValue: 10,
    });
  });

  test("omits disabled windows, including exhausted leases left in Redis", async () => {
    await Promise.all(leases.map((_, index) => seed(index, { remainingBudget: 0 })));
    const send = vi.spyOn(redis, "sendCommand");
    const noKeyLimits = { id: keyId, limits: disabledLimits };
    const noUserLimits = { id: userId, limits: disabledLimits };
    expect(
      await RateLimitService.checkKeyUserCostLimitsWithLease(noKeyLimits, noUserLimits)
    ).toEqual({ allowed: true });
    expect(send).not.toHaveBeenCalled();

    const dailyOnly = {
      id: userId,
      limits: { ...disabledLimits, limit_daily_usd: 10, daily_reset_mode: "rolling" as const },
    };
    expect(await RateLimitService.checkKeyUserCostLimitsWithLease(noKeyLimits, dailyOnly)).toEqual({
      allowed: false,
      entityType: "user",
      window: "daily",
      reason: "User daily cost limit reached (usage: 4.0000/10.0000)",
    });
    expect(send.mock.calls.map(([command]) => [command.name, ...command.args])).toEqual([
      ["get", leaseKeys[3]],
    ]);
  });

  test.each(["missing", "malformed", "expired", "changed limit"])(
    "refreshes a %s lease only when reached",
    async (state) => {
      await seed(0);
      await seed(1);
      if (state === "malformed") await redis.set(leaseKeys[2], "{invalid", "EX", 120);
      if (state === "expired") await seed(2, { snapshotAtMs: Date.now() - 120_000 });
      if (state === "changed limit") await seed(2, { limitAmount: 50 });
      vi.mocked(sumKeyCostInTimeRange).mockResolvedValueOnce(12);
      expect(await RateLimitService.checkKeyUserCostLimitsWithLease(key, user)).toEqual({
        allowed: false,
        entityType: "key",
        window: "daily",
        reason: "Key daily cost limit reached (usage: 12.0000/10.0000)",
      });
      expect(sumKeyCostInTimeRange).toHaveBeenCalledTimes(1);
      expect(sumUserCostInTimeRange).not.toHaveBeenCalled();
      expect(await redis.mget(leaseKeys.slice(3))).toEqual([null, null, null, null, null]);
      expect(deserializeLease((await redis.get(leaseKeys[2]))!)).toMatchObject({
        limitAmount: 10,
        remainingBudget: 0,
        currentUsage: 12,
        resetTime: "08:30",
        resetMode: "fixed",
      });
    }
  );

  test("refreshes at the fixed 5h reset boundary from the mixed counter, and clips the rolling 5h refresh by the later reset", async () => {
    const resetMs = Date.now();
    const generalReset = new Date(resetMs - 20_000);
    const rollingReset = new Date(resetMs - 10_000);
    const counter = `key:${keyId}:cost_5h_fixed`;
    touched.add(counter);
    await redis.set(counter, "1.25|2.75", "EX", 120);
    await Promise.all(leases.map((_, index) => seed(index)));
    await seed(0, { windowResetAtMs: resetMs, remainingBudget: 0 });
    await seed(1, { costResetAtMs: generalReset.getTime(), remainingBudget: 0 });
    for (const index of [3, 5, 7]) await seed(index, { costResetAtMs: generalReset.getTime() });
    const userWithReset = {
      ...user,
      limits: { ...user.limits, cost_reset_at: generalReset, limit_5h_cost_reset_at: rollingReset },
    };

    expect(await RateLimitService.checkKeyUserCostLimitsWithLease(key, userWithReset)).toEqual({
      allowed: true,
    });
    expect(sumKeyCostInTimeRange).not.toHaveBeenCalled();
    expect(sumUserCostInTimeRange).toHaveBeenCalledExactlyOnceWith(
      userId,
      rollingReset,
      expect.any(Date)
    );
    expect(deserializeLease((await redis.get(leaseKeys[0]))!)).toMatchObject({
      currentUsage: 4,
      remainingBudget: 0.5,
      windowResetAtMs: expect.any(Number),
    });
    expect(deserializeLease((await redis.get(leaseKeys[1]))!)).toMatchObject({
      remainingBudget: 0.5,
      costResetAtMs: rollingReset.getTime(),
    });
  });

  test("re-reads a later balance settled while an earlier miss is being refreshed", async () => {
    await seed(0);
    await seed(1);
    await seed(3);
    let settlement: DecrementLeaseBudgetResult | undefined;
    vi.mocked(sumKeyCostInTimeRange).mockImplementationOnce(async () => {
      settlement = await LeaseService.decrementLeaseBudget({
        entityType: "user",
        entityId: userId,
        window: "daily",
        resetMode: "rolling",
        cost: 0.5,
      });
      return 0;
    });

    expect(await RateLimitService.checkKeyUserCostLimitsWithLease(key, user)).toMatchObject({
      allowed: false,
      entityType: "user",
      window: "daily",
    });
    expect(settlement).toMatchObject({ success: true, newRemaining: 0 });
    expect(await redis.get(leaseKeys[4])).toBeNull();
    expect(sumUserCostInTimeRange).not.toHaveBeenCalled();
  });

  test("isolates WRONGTYPE on one lease without overwriting it or masking a later rejection", async () => {
    await redis.lpush(leaseKeys[0], "not a lease");
    await seed(1, { remainingBudget: 0 });
    expect(await RateLimitService.checkKeyUserCostLimitsWithLease(key, user)).toMatchObject({
      allowed: false,
      entityType: "user",
      window: "5h",
    });
    expect(await redis.lrange(leaseKeys[0], 0, -1)).toEqual(["not a lease"]);
    expect(sumKeyCostInTimeRange).not.toHaveBeenCalled();
    expect(sumUserCostInTimeRange).not.toHaveBeenCalled();
  });

  test("falls back to individual checks if the batch command fails", async () => {
    await seed(0);
    await seed(1, { remainingBudget: 0 });
    vi.spyOn(redis, "mget").mockRejectedValueOnce(new Error("batch unavailable"));
    expect(await RateLimitService.checkKeyUserCostLimitsWithLease(key, user)).toMatchObject({
      allowed: false,
      entityType: "user",
      window: "5h",
    });
    expect(sumUserCostInTimeRange).not.toHaveBeenCalled();
  });

  test("with Redis disabled, the fixed counter fails open but DB-backed quotas still reject", async () => {
    vi.stubEnv("ENABLE_RATE_LIMIT", "false");
    const send = vi.spyOn(redis, "sendCommand");
    vi.mocked(sumUserCostInTimeRange).mockResolvedValueOnce(10);
    expect(await RateLimitService.checkKeyUserCostLimitsWithLease(key, user)).toMatchObject({
      allowed: false,
      entityType: "user",
      window: "5h",
    });
    expect(send).not.toHaveBeenCalled();
    expect(sumKeyCostInTimeRange).not.toHaveBeenCalled();
    expect(sumUserCostInTimeRange).toHaveBeenCalledTimes(1);
  });
});

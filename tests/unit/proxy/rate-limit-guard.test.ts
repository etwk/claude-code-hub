import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProxyRateLimitGuard } from "@/app/v1/_lib/proxy/rate-limit-guard";
import { getResetInfoWithMode } from "@/lib/rate-limit/time-utils";

const generateSessionIdMock = vi.hoisted(() => vi.fn(() => "sess_generated"));

const rateLimitServiceMock = vi.hoisted(() => ({
  checkTotalCostLimit: vi.fn(),
  checkAndTrackKeyUserSession: vi.fn(),
  checkRpmLimit: vi.fn(),
  checkKeyUserCostLimitsWithLease: vi.fn(),
  get5hWindowResetAt: vi.fn<() => Promise<Date | null>>(),
}));

vi.mock("@/lib/rate-limit", () => ({
  RateLimitService: rateLimitServiceMock,
}));

vi.mock("@/lib/session-manager", () => ({
  SessionManager: {
    generateSessionId: generateSessionIdMock,
  },
}));

vi.mock("@/lib/logger", () => ({
  logger: {
    warn: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

describe("ProxyRateLimitGuard", () => {
  const createSession = (overrides?: {
    user?: Partial<{
      id: number;
      rpm: number | null;
      dailyQuota: number | null;
      dailyResetMode: "fixed" | "rolling";
      dailyResetTime: string;
      limit5hUsd: number | null;
      limit5hResetMode: "fixed" | "rolling";
      limitWeeklyUsd: number | null;
      limitMonthlyUsd: number | null;
      limitTotalUsd: number | null;
      limitConcurrentSessions: number | null;
    }>;
    key?: Partial<{
      id: number;
      key: string;
      limit5hUsd: number | null;
      limit5hResetMode: "fixed" | "rolling";
      limitDailyUsd: number | null;
      dailyResetMode: "fixed" | "rolling";
      dailyResetTime: string;
      limitWeeklyUsd: number | null;
      limitMonthlyUsd: number | null;
      limitTotalUsd: number | null;
      limitConcurrentSessions: number;
    }>;
  }) => {
    const session = {
      sessionId: "sess_test",
      authState: {
        user: {
          id: 1,
          rpm: null,
          dailyQuota: null,
          dailyResetMode: "fixed",
          dailyResetTime: "00:00",
          limit5hUsd: null,
          limit5hResetMode: "rolling",
          limitWeeklyUsd: null,
          limitMonthlyUsd: null,
          limitTotalUsd: null,
          limitConcurrentSessions: null,
          ...overrides?.user,
        },
        key: {
          id: 2,
          key: "k_test",
          limit5hUsd: null,
          limit5hResetMode: "rolling",
          limitDailyUsd: null,
          dailyResetMode: "fixed",
          dailyResetTime: "00:00",
          limitWeeklyUsd: null,
          limitMonthlyUsd: null,
          limitTotalUsd: null,
          limitConcurrentSessions: 0,
          ...overrides?.key,
        },
      },
    } as any;

    session.setSessionId = (id: string) => {
      session.sessionId = id;
    };

    return session;
  };

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-03-01T12:15:00Z"));
    vi.clearAllMocks();
    generateSessionIdMock.mockReturnValue("sess_generated");

    rateLimitServiceMock.checkTotalCostLimit.mockResolvedValue({ allowed: true });
    rateLimitServiceMock.checkAndTrackKeyUserSession.mockResolvedValue({
      allowed: true,
      keyCount: 0,
      userCount: 0,
      trackedKey: false,
      trackedUser: false,
    });
    rateLimitServiceMock.checkRpmLimit.mockResolvedValue({ allowed: true });
    rateLimitServiceMock.checkKeyUserCostLimitsWithLease.mockResolvedValue({ allowed: true });
    rateLimitServiceMock.get5hWindowResetAt.mockResolvedValue(null);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["key", "user"] as const)(
    "reports a fixed daily rejection for the %s quota",
    async (entityType) => {
      rateLimitServiceMock.checkKeyUserCostLimitsWithLease.mockResolvedValueOnce({
        allowed: false,
        entityType,
        window: "daily",
        reason: "daily cost limit reached (usage: 20.0000/10.0000)",
      });
      const session = createSession({
        key: { limitDailyUsd: 10, dailyResetTime: "12:30" },
        user: { dailyQuota: 10, dailyResetTime: "18:45" },
      });
      const reset = await getResetInfoWithMode(
        "daily",
        entityType === "key" ? "12:30" : "18:45",
        "fixed"
      );

      await expect(ProxyRateLimitGuard.ensure(session)).rejects.toMatchObject({
        name: "RateLimitError",
        limitType: "daily_quota",
        currentUsage: 20,
        limitValue: 10,
        resetTime: reset.resetAt?.toISOString(),
      });
    }
  );

  it("Key 总限额超限应拦截（usd_total）", async () => {
    rateLimitServiceMock.checkTotalCostLimit.mockResolvedValueOnce({
      allowed: false,
      current: 20,
      reason: "Key total limit exceeded",
    });

    const session = createSession({
      key: { limitTotalUsd: 10 },
    });

    await expect(ProxyRateLimitGuard.ensure(session)).rejects.toMatchObject({
      name: "RateLimitError",
      limitType: "usd_total",
      currentUsage: 20,
      limitValue: 10,
    });
  });

  it("User 总限额超限应拦截（usd_total）", async () => {
    rateLimitServiceMock.checkTotalCostLimit
      .mockResolvedValueOnce({ allowed: true }) // key total
      .mockResolvedValueOnce({ allowed: false, current: 20, reason: "User total limit exceeded" }); // user total

    const session = createSession({
      user: { limitTotalUsd: 10 },
    });

    await expect(ProxyRateLimitGuard.ensure(session)).rejects.toMatchObject({
      name: "RateLimitError",
      limitType: "usd_total",
      currentUsage: 20,
      limitValue: 10,
    });
  });

  it("Key 并发 Session 超限应拦截（concurrent_sessions）", async () => {
    rateLimitServiceMock.checkAndTrackKeyUserSession.mockResolvedValueOnce({
      allowed: false,
      rejectedBy: "key",
      reasonParams: { current: 2, limit: 1, target: "key" },
      keyCount: 2,
      userCount: 0,
      trackedKey: false,
      trackedUser: false,
    });

    const session = createSession({
      key: { limitConcurrentSessions: 1 },
    });

    await expect(ProxyRateLimitGuard.ensure(session)).rejects.toMatchObject({
      name: "RateLimitError",
      limitType: "concurrent_sessions",
      currentUsage: 2,
      limitValue: 1,
    });
  });

  it("User 并发 Session 超限应拦截（concurrent_sessions）", async () => {
    rateLimitServiceMock.checkAndTrackKeyUserSession.mockResolvedValueOnce({
      allowed: false,
      rejectedBy: "user",
      reasonParams: { current: 2, limit: 1, target: "user" },
      keyCount: 0,
      userCount: 2,
      trackedKey: false,
      trackedUser: false,
    });

    const session = createSession({
      user: { limitConcurrentSessions: 1 },
      key: { limitConcurrentSessions: 10 },
    });

    await expect(ProxyRateLimitGuard.ensure(session)).rejects.toMatchObject({
      name: "RateLimitError",
      limitType: "concurrent_sessions",
      currentUsage: 2,
      limitValue: 1,
    });
  });

  it("当 Key 并发未设置（0）且 User 并发已设置时，Key 并发检查应继承 User 并发上限", async () => {
    const session = createSession({
      user: { limitConcurrentSessions: 15 },
      key: { limitConcurrentSessions: 0 },
    });

    await expect(ProxyRateLimitGuard.ensure(session)).resolves.toBeUndefined();

    expect(rateLimitServiceMock.checkAndTrackKeyUserSession).toHaveBeenCalledWith(
      2,
      1,
      "sess_test",
      15,
      15
    );
  });

  it("User RPM 超限应拦截（rpm）", async () => {
    rateLimitServiceMock.checkRpmLimit.mockResolvedValueOnce({
      allowed: false,
      current: 10,
      reason: "用户每分钟请求数上限已达到（10/5）",
    });

    const session = createSession({
      user: { rpm: 5 },
    });

    await expect(ProxyRateLimitGuard.ensure(session)).rejects.toMatchObject({
      name: "RateLimitError",
      limitType: "rpm",
      currentUsage: 10,
      limitValue: 5,
    });
    expect(rateLimitServiceMock.checkKeyUserCostLimitsWithLease).not.toHaveBeenCalled();
  });

  it.each(["key", "user"] as const)(
    "reports a rolling 5h rejection for the %s quota",
    async (entityType) => {
      rateLimitServiceMock.checkKeyUserCostLimitsWithLease.mockResolvedValueOnce({
        allowed: false,
        entityType,
        window: "5h",
        reason: "5h cost limit reached (usage: 20.0000/10.0000)",
      });

      await expect(ProxyRateLimitGuard.ensure(createSession())).rejects.toMatchObject({
        name: "RateLimitError",
        limitType: "usd_5h",
        currentUsage: 20,
        limitValue: 10,
        resetTime: null,
        message: expect.stringContaining("rolling window cost limit exceeded"),
      });
    }
  );

  it("Key 5h fixed 超限应带 resetTime", async () => {
    const resetAt = "2026-03-01T12:00:00.000Z";
    rateLimitServiceMock.checkKeyUserCostLimitsWithLease.mockResolvedValueOnce({
      allowed: false,
      entityType: "key",
      window: "5h",
      reason: "Key 5h cost limit reached (usage: 20.0000/10.0000)",
    });
    rateLimitServiceMock.get5hWindowResetAt.mockResolvedValueOnce(new Date(resetAt));

    const session = createSession({ key: { limit5hUsd: 10, limit5hResetMode: "fixed" } });
    await expect(ProxyRateLimitGuard.ensure(session)).rejects.toMatchObject({
      name: "RateLimitError",
      message:
        "5-hour cost limit exceeded: $20.0000 USD (limit: $10.0000 USD). Resets at 2026-03-01T12:00:00.000Z",
      limitType: "usd_5h",
      currentUsage: 20,
      limitValue: 10,
      resetTime: resetAt,
    });
  });

  it.each([
    ["key", "weekly"],
    ["user", "weekly"],
    ["key", "monthly"],
    ["user", "monthly"],
  ] as const)("reports the %s %s rejection", async (entityType, window) => {
    rateLimitServiceMock.checkKeyUserCostLimitsWithLease.mockResolvedValueOnce({
      allowed: false,
      entityType,
      window,
      reason: `${window} cost limit reached (usage: 200.0000/10.0000)`,
    });

    await expect(ProxyRateLimitGuard.ensure(createSession())).rejects.toMatchObject({
      name: "RateLimitError",
      limitType: `usd_${window}`,
      currentUsage: 200,
      limitValue: 10,
      resetTime: expect.any(String),
    });
  });

  it("当 sessionId 缺失时，应兜底生成并继续并发检查", async () => {
    const session = createSession() as any;
    session.sessionId = undefined;

    await expect(ProxyRateLimitGuard.ensure(session)).resolves.toBeUndefined();

    expect(generateSessionIdMock).toHaveBeenCalledTimes(1);
    expect(session.sessionId).toBe("sess_generated");
    expect(rateLimitServiceMock.checkAndTrackKeyUserSession).toHaveBeenCalledWith(
      2,
      1,
      "sess_generated",
      expect.any(Number),
      expect.any(Number)
    );
  });

  it("reports a rolling daily rejection without a fixed reset", async () => {
    rateLimitServiceMock.checkKeyUserCostLimitsWithLease.mockResolvedValueOnce({
      allowed: false,
      entityType: "user",
      window: "daily",
      reason: "User daily cost limit reached (usage: 15.0000/10.0000)",
    });
    const session = createSession({ user: { dailyQuota: 10, dailyResetMode: "rolling" } });

    await expect(ProxyRateLimitGuard.ensure(session)).rejects.toMatchObject({
      name: "RateLimitError",
      limitType: "daily_quota",
      currentUsage: 15,
      limitValue: 10,
      resetTime: null,
      message: expect.stringContaining("24-hour rolling window cost limit exceeded"),
    });
  });
});

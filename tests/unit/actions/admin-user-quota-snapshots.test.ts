import { afterEach, describe, expect, test, vi } from "vitest";
import { getUserQuotaSnapshots } from "@/app/[locale]/dashboard/quotas/users/_lib/get-user-quota-snapshots";
import { getResetInfoWithMode, getTimeRangeForPeriodWithMode } from "@/lib/rate-limit/time-utils";
import { resolveSystemTimezone } from "@/lib/utils/timezone";
import { sumUserCostInTimeRangeBatch } from "@/repository/statistics";

vi.mock("@/lib/utils/timezone", () => ({ resolveSystemTimezone: vi.fn() }));
vi.mock("@/repository/statistics", () => ({ sumUserCostInTimeRangeBatch: vi.fn() }));

const now = new Date("2026-03-08T07:20:30.450Z");
const fixed = {
  id: 1,
  rpm: 30,
  dailyQuota: 50,
  dailyResetTime: "8:30",
  dailyResetMode: "fixed",
} as const;
const rolling = { ...fixed, id: 2, dailyResetMode: "rolling" } as const;

describe("admin quota snapshots", () => {
  afterEach(() => vi.useRealTimers());

  test("keeps fixed/DST and rolling bounds, per-row cost resets, limits and no-usage results", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    vi.mocked(resolveSystemTimezone).mockResolvedValue("America/New_York");
    const fixedRange = await getTimeRangeForPeriodWithMode("daily", fixed.dailyResetTime, "fixed");
    const fixedReset = await getResetInfoWithMode("daily", fixed.dailyResetTime, "fixed");
    const rollingReset = new Date("2026-03-07T18:45:13.867Z");
    const futureReset = new Date("2026-03-08T08:00:00Z");
    vi.mocked(resolveSystemTimezone).mockClear();
    vi.mocked(sumUserCostInTimeRangeBatch).mockResolvedValue(
      new Map([
        [1, 21.25],
        [2, 0],
        [3, 0],
      ])
    );

    const result = await getUserQuotaSnapshots([
      { ...fixed, costResetAt: new Date("2025-01-01T00:00:00Z") },
      { ...rolling, costResetAt: rollingReset },
      { ...fixed, id: 3, costResetAt: futureReset },
      { ...fixed, id: 4 }, // missing/deleted after listing
    ]);
    expect(sumUserCostInTimeRangeBatch).toHaveBeenCalledExactlyOnceWith([
      expect.objectContaining({ userId: 1, ...fixedRange }),
      expect.objectContaining({ userId: 2, startTime: rollingReset, endTime: now }),
      expect.objectContaining({ userId: 3, startTime: futureReset, endTime: now }),
      expect.objectContaining({ userId: 4, ...fixedRange }),
    ]);
    expect(result.get(1)).toEqual({
      rpm: { current: 0, limit: 30, window: "per_minute" },
      dailyCost: { current: 21.25, limit: 50, resetAt: fixedReset.resetAt },
    });
    expect(result.get(2)?.dailyCost).toEqual({ current: 0, limit: 50, resetAt: undefined });
    expect(result.has(4)).toBe(false);
    expect(resolveSystemTimezone).toHaveBeenCalledTimes(1);
  });

  test("caps 2,000 rows at four queries and keeps other chunks on query failure", async () => {
    const batch = vi.mocked(sumUserCostInTimeRangeBatch);
    batch.mockImplementation(async (windows) => new Map(windows.map(({ userId }) => [userId, 4])));
    const quotaUsers = Array.from({ length: 2000 }, (_, i) => ({ ...rolling, id: i + 1 }));
    const snapshots = await getUserQuotaSnapshots(quotaUsers);
    expect(batch).toHaveBeenCalledTimes(4);
    expect(snapshots.get(2000)?.dailyCost.current).toBe(4);

    batch.mockClear();
    batch.mockRejectedValueOnce(new Error("ledger unavailable"));
    const degraded = await getUserQuotaSnapshots(quotaUsers);
    expect(batch).toHaveBeenCalledTimes(4);
    expect(degraded.has(500)).toBe(false);
    expect(degraded.get(501)?.dailyCost.current).toBe(4);
    expect(degraded.get(2000)?.dailyCost.current).toBe(4);
    expect(resolveSystemTimezone).not.toHaveBeenCalled();
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { generateCostAlerts } from "@/lib/notification/tasks/cost-alert";

const { where, sumCosts, logError } = vi.hoisted(() => ({
  where: vi.fn(),
  sumCosts: vi.fn(),
  logError: vi.fn(),
}));
vi.mock("@/drizzle/db", () => ({ db: { select: () => ({ from: () => ({ where }) }) } }));
vi.mock("@/repository/usage-ledger", () => ({ sumLedgerAlertCostsByOwner: sumCosts }));
vi.mock("@/lib/logger", () => ({ logger: { info: vi.fn(), error: logError } }));
vi.mock("@/lib/utils/timezone", () => ({ resolveSystemTimezone: async () => "America/New_York" }));

const now = new Date("2025-03-10T09:30:45.123Z");
const key = {
  id: 8,
  key: "private-key",
  name: "Named key",
  limit5h: "10.00",
  limitWeek: "100.00",
  limitMonth: "1000.00",
};
const provider = { id: 7, name: "Named provider", limitWeek: "10.00", limitMonth: "20.00" };

describe("scheduled cost alerts", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    where.mockResolvedValue([]);
    sumCosts.mockResolvedValue(new Map());
  });

  afterEach(() => vi.useRealTimers());

  it("keeps rolling hours and natural timezone windows across a DST change", async () => {
    where.mockResolvedValueOnce([key]).mockResolvedValueOnce([provider]);
    sumCosts
      .mockResolvedValueOnce(new Map([[key.key, [8, 80, 799]]]))
      .mockResolvedValueOnce(new Map([[String(provider.id), [8, 16]]]));
    const weekly = { startTime: new Date("2025-03-10T04:00:00Z"), endTime: now };
    const monthly = { startTime: new Date("2025-03-01T05:00:00Z"), endTime: now };

    const alerts = await generateCostAlerts(0.8);

    expect(sumCosts.mock.calls).toEqual([
      [
        "key",
        [key.key],
        [{ startTime: new Date("2025-03-10T04:30:45.123Z"), endTime: now }, weekly, monthly],
      ],
      ["provider", [provider.id], [weekly, monthly]],
    ]);
    expect(alerts).toEqual([
      {
        targetType: "user",
        targetId: key.id,
        targetName: key.name,
        period: "5小时",
        currentCost: 8,
        quotaLimit: 10,
        threshold: 0.8,
      },
      {
        targetType: "user",
        targetId: key.id,
        targetName: key.name,
        period: "本周",
        currentCost: 80,
        quotaLimit: 100,
        threshold: 0.8,
      },
      {
        targetType: "provider",
        targetId: provider.id,
        targetName: provider.name,
        period: "本周",
        currentCost: 8,
        quotaLimit: 10,
        threshold: 0.8,
      },
      {
        targetType: "provider",
        targetId: provider.id,
        targetName: provider.name,
        period: "本月",
        currentCost: 16,
        quotaLimit: 20,
        threshold: 0.8,
      },
    ]);
  });

  it("does not read the ledger if there are no configured targets", async () => {
    expect(await generateCostAlerts(0.8)).toEqual([]);
    expect(sumCosts).not.toHaveBeenCalled();
  });

  it("keeps a zero balance for owners with no usage and ignores nonpositive limits", async () => {
    where.mockResolvedValueOnce([{ ...key, limitWeek: "0", limitMonth: "-10" }]);
    expect(await generateCostAlerts(0)).toEqual([
      {
        targetType: "user",
        targetId: key.id,
        targetName: key.name,
        period: "5小时",
        currentCost: 0,
        quotaLimit: 10,
        threshold: 0,
      },
    ]);
  });

  it("does not leak key parameters when a ledger read fails or skip the provider alerts", async () => {
    where.mockResolvedValueOnce([key]).mockResolvedValueOnce([provider]);
    sumCosts
      .mockRejectedValueOnce(new Error(`query parameters: ${key.key}`))
      .mockResolvedValueOnce(new Map([[String(provider.id), [8, 0]]]));

    const alerts = await generateCostAlerts(0.8);
    expect(
      alerts.map(({ targetType, targetId, period }) => [targetType, targetId, period])
    ).toEqual([["provider", provider.id, "本周"]]);
    expect(logError.mock.calls).toEqual([[{ action: "check_user_quotas_error" }]]);
  });
});

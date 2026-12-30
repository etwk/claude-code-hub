import { beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "@/drizzle/db";
import {
  getKeyStatisticsFromDB,
  getMixedStatisticsFromDB,
  getUserStatisticsFromDB,
} from "@/repository/statistics";

vi.mock("@/drizzle/db", () => ({
  db: {
    execute: vi.fn(),
  },
}));

describe("statistics timezone buckets", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("serializes local SQL buckets as instants in the configured timezone", async () => {
    vi.mocked(db.execute)
      .mockResolvedValueOnce([{ bucket: "2026-05-30 00:00:00" }])
      .mockResolvedValueOnce([
        {
          user_id: 1,
          user_name: "alice",
          bucket: "2026-05-30 00:00:00",
          api_calls: "3",
          total_cost: "1.25",
        },
      ]);

    const rows = await getUserStatisticsFromDB("7days", "Asia/Shanghai");

    expect(rows).toHaveLength(1);
    expect(new Date(rows[0].date).toISOString()).toBe("2026-05-29T16:00:00.000Z");
    expect(rows[0].api_calls).toBe(3);
    expect(rows[0].total_cost).toBe("1.25");
  });

  it("keeps users with no ledger activity and fills every missing hour", async () => {
    const bucket = "2026-05-01 01:00:00";
    vi.mocked(db.execute)
      .mockResolvedValueOnce([{ bucket: "2026-05-01 00:00:00" }, { bucket }])
      .mockResolvedValueOnce([
        { user_id: 1, user_name: "Bob", bucket, api_calls: "2", total_cost: "3.90" },
        { user_id: 2, user_name: "Alice", bucket: null, api_calls: "0", total_cost: "0" },
      ]);
    const rows = await getUserStatisticsFromDB("today", "UTC");
    expect(rows.map((row) => [row.user_name, row.api_calls, row.total_cost])).toEqual([
      ["Alice", 0, 0],
      ["Bob", 0, 0],
      ["Alice", 0, 0],
      ["Bob", 2, "3.90"],
    ]);
  });

  it.each(["keys", "mixed"])("keeps zero-usage keys isolated in %s mode", async (mode) => {
    const bucket = "2026-05-01 00:00:00";
    const inactiveKey = { key_id: 4, key_name: "unused", bucket: null };
    vi.mocked(db.execute)
      .mockResolvedValueOnce([{ bucket }])
      .mockResolvedValueOnce(
        mode === "mixed"
          ? [inactiveKey, { key_id: null, bucket, api_calls: "7", total_cost: "2.10" }]
          : [inactiveKey]
      );
    if (mode === "mixed") {
      const { ownKeys, othersAggregate } = await getMixedStatisticsFromDB(2, "today", "UTC");
      expect(ownKeys).toMatchObject([
        { key_id: 4, key_name: "unused", api_calls: 0, total_cost: 0 },
      ]);
      expect(othersAggregate).toMatchObject([{ user_id: -1, api_calls: 7, total_cost: "2.10" }]);
    } else {
      const rows = await getKeyStatisticsFromDB(2, "today", "UTC");
      expect(rows).toMatchObject([{ key_id: 4, key_name: "unused", api_calls: 0, total_cost: 0 }]);
    }
  });

  it("keeps thisMonth buckets when postgres returns a short timezone offset", async () => {
    vi.mocked(db.execute)
      .mockResolvedValueOnce([{ bucket: "2026-05-01 00:00:00-04" }])
      .mockResolvedValueOnce([
        {
          user_id: 1,
          user_name: "alice",
          bucket: "2026-05-01 00:00:00-04",
          api_calls: "4",
          total_cost: "2.50",
        },
      ]);

    const rows = await getUserStatisticsFromDB("thisMonth", "Asia/Shanghai");

    expect(rows).toHaveLength(1);
    expect(new Date(rows[0].date).toISOString()).toBe("2026-04-30T16:00:00.000Z");
    expect(rows[0].api_calls).toBe(4);
    expect(rows[0].total_cost).toBe("2.50");
  });
});

import { DatabaseSync } from "node:sqlite";
import { drizzle } from "drizzle-orm/pg-proxy";
import { afterEach, expect, it, vi } from "vitest";
import { sumKeyQuotaCostsById, sumUserQuotaCosts } from "@/repository/statistics";

// Run the actual Drizzle statement, including the total's separate upper bound.
const { execute } = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock("@/drizzle/db", () => ({ db: drizzle(execute) }));

afterEach(() => {
  vi.restoreAllMocks();
});

it("keeps old spend in all-time key and user totals, but not in rolling ranges or after a reset", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.exec(`
      CREATE TABLE keys(id, key);
      INSERT INTO keys VALUES (3, 'first');
      CREATE TABLE usage_cost_hourly(scope, owner, bucket, cost_usd, is_job);
      INSERT INTO usage_cost_hourly VALUES
        ('key', 'first', '2021-01-01T00:00:00.000Z', 2, false),
        ('key', 'first', '2026-03-19T10:00:00.000Z', 3, true),
        ('user', '1', '2021-01-01T00:00:00.000Z', 10, false),
        ('user', '1', '2026-03-19T10:00:00.000Z', 3, true),
        ('user', '1', '2026-03-19T12:00:00.000Z', 5, true);
    `);
    execute.mockImplementation(async (sql: string, params: (number | string)[]) => {
      const statement = db.prepare(sql.replace(/\$\d+/g, "?"));
      statement.setReturnArrays(true);
      return { rows: statement.all(...params) };
    });
    const endTime = new Date("2026-03-19T12:00:00Z");
    vi.spyOn(Date, "now").mockReturnValue(endTime.getTime());
    const range = { startTime: new Date("2026-03-19T07:00:00Z"), endTime };
    const ranges = { range5h: range, rangeDaily: range, rangeWeekly: range, rangeMonthly: range };
    expect(await sumUserQuotaCosts(1, ranges, Infinity)).toMatchObject({
      cost5h: 3,
      costTotal: 13,
    });
    expect(await sumKeyQuotaCostsById(3, ranges, Infinity)).toMatchObject({
      costDaily: 3,
      costTotal: 5,
    });
    expect((await sumUserQuotaCosts(1, ranges, Infinity, range.startTime)).costTotal).toBe(3);
  } finally {
    db.close();
  }
});

import "server-only";

import { and, eq, gte, lt, sql } from "drizzle-orm";
import { db } from "@/drizzle/db";
import { usageLedger } from "@/drizzle/schema";
import { LEDGER_BILLING_CONDITION } from "./_shared/ledger-conditions";
import { type CostScope, costRows } from "./_shared/ledger-costs";

/**
 * Unified cost sum for quota checks within a time range.
 */
export async function sumLedgerCostInTimeRange(
  entityType: CostScope,
  entityId: number | string,
  startTime: Date,
  endTime: Date
): Promise<string> {
  const result = await db
    .select({ total: sql<string>`COALESCE(SUM(costs.cost_usd), 0)` })
    .from(costRows(entityType, entityId, [startTime, endTime]))
    .where(
      sql`costs.created_at >= ${startTime.toISOString()} AND costs.created_at < ${endTime.toISOString()}`
    );
  return result[0]?.total ?? "0";
}

/**
 * Total cost with optional resetAt support (for total-limit quota checks).
 * resetAt=null means all-time; a valid Date means cumulative from that point.
 */
export async function sumLedgerTotalCost(
  entityType: CostScope,
  entityId: number | string,
  resetAt?: Date | null
): Promise<string> {
  const effectiveStart =
    resetAt instanceof Date && !Number.isNaN(resetAt.getTime()) ? resetAt : null;

  const result = await db
    .select({ total: sql<string>`COALESCE(SUM(costs.cost_usd), 0)` })
    .from(costRows(entityType, entityId, [effectiveStart]))
    .where(effectiveStart ? sql`costs.created_at >= ${effectiveStart.toISOString()}` : undefined);
  return result[0]?.total ?? "0";
}

/**
 * Batch total cost grouped by entity (single SQL query).
 * Returns Map of entityId (as string) -> totalCost.
 * @param maxAgeDays - Only include ledger rows created within this many days (default 365).
 *                     Pass Infinity or a non-positive number to include all-time records.
 */
export async function sumLedgerTotalCostBatch(
  entityType: "user" | "key",
  entityIds: number[] | string[],
  maxAgeDays: number = 365
): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  if (entityIds.length === 0) return result;

  for (const id of entityIds) {
    result.set(String(id), "0");
  }

  const cutoff =
    Number.isFinite(maxAgeDays) && maxAgeDays > 0
      ? new Date(Date.now() - Math.floor(maxAgeDays) * 24 * 60 * 60 * 1000)
      : null;
  const rows = await db
    .select({
      entityId: sql<number | string>`costs.owner`,
      total: sql<string>`SUM(costs.cost_usd)`,
    })
    .from(costRows(entityType, entityIds, [cutoff]))
    .where(cutoff ? sql`costs.created_at >= ${cutoff.toISOString()}` : undefined)
    .groupBy(sql`costs.owner`);
  for (const row of rows) result.set(String(row.entityId), row.total ?? "0");
  return result;
}

/**
 * Multi-period quota costs in a single query via conditional aggregation.
 * Returns costs in the same order as the input ranges array.
 */
export async function sumLedgerQuotaCosts(
  entityType: "user" | "key",
  entityId: number | string,
  ranges: Array<{ start: Date; end: Date }>
): Promise<string[]> {
  if (ranges.length === 0) return [];

  const totals = ranges.map(
    ({ start, end }, i) =>
      sql`COALESCE(SUM(costs.cost_usd) FILTER (WHERE costs.created_at >= ${start.toISOString()} AND costs.created_at < ${end.toISOString()}), 0) AS ${sql.identifier(`r${i}`)}`
  );
  const bounds = ranges.flatMap(({ start, end }) => [start, end]);
  const earliest = new Date(Math.min(...ranges.map(({ start }) => start.getTime())));
  const latest = new Date(Math.max(...ranges.map(({ end }) => end.getTime())));
  const query = sql`
    SELECT ${sql.join(totals, sql`, `)} FROM ${costRows(entityType, entityId, bounds)}
    WHERE costs.created_at >= ${earliest.toISOString()} AND costs.created_at < ${latest.toISOString()}`;

  const rows = await db.execute(query);
  const row = (rows as unknown as Record<string, string>[])[0] ?? {};
  return ranges.map((_, i) => row[`r${i}`] ?? "0");
}

// costRows binds the owner list again for each split hour. Cap parameters per statement
// without limiting the number of owners considered for an alert run.
const ALERT_OWNER_BATCH_SIZE = 256;

/** Scheduled alert subtotals by ledger owner, in the same order as the input windows. */
export async function sumLedgerAlertCostsByOwner(
  scope: "key" | "provider",
  owners: string[] | number[],
  ranges: readonly { startTime: Date; endTime: Date }[]
): Promise<Map<string, number[]>> {
  const result = new Map<string, number[]>();
  if (!owners.length || !ranges.length) return result;

  const totals = ranges.map(
    ({ startTime, endTime }, index) => sql`
      COALESCE(SUM(costs.cost_usd) FILTER (
        WHERE costs.created_at >= ${startTime.toISOString()}
          AND costs.created_at < ${endTime.toISOString()}
      ), 0) AS ${sql.identifier(`r${index}`)}`
  );
  const bounds = ranges.flatMap(({ startTime, endTime }) => [startTime, endTime]);
  const earliest = new Date(Math.min(...ranges.map(({ startTime }) => startTime.getTime())));
  const latest = new Date(Math.max(...ranges.map(({ endTime }) => endTime.getTime())));
  for (let offset = 0; offset < owners.length; offset += ALERT_OWNER_BATCH_SIZE) {
    const rows = await db.execute<Record<string, string>>(sql`
      SELECT costs.owner, ${sql.join(totals, sql`, `)}
      FROM ${costRows(scope, owners.slice(offset, offset + ALERT_OWNER_BATCH_SIZE), bounds)}
      WHERE costs.created_at >= ${earliest.toISOString()} AND costs.created_at < ${latest.toISOString()}
      GROUP BY costs.owner`);
    for (const row of rows) {
      result.set(
        row.owner,
        ranges.map((_, index) => Number(row[`r${index}`]))
      );
    }
  }
  return result;
}

/**
 * Request count within a time range for rate-limit checks.
 */
export async function countLedgerRequestsInTimeRange(
  entityType: "user" | "key",
  entityId: number | string,
  startTime: Date,
  endTime: Date
): Promise<number> {
  const result = await db
    .select({ count: sql<number>`COUNT(*)` })
    .from(usageLedger)
    .where(
      and(
        eq(entityType === "user" ? usageLedger.userId : usageLedger.key, entityId),
        gte(usageLedger.createdAt, startTime),
        lt(usageLedger.createdAt, endTime),
        LEDGER_BILLING_CONDITION
      )
    );
  return Number(result[0]?.count ?? 0);
}

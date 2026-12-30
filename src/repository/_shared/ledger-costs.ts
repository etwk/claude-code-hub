import { eq, gte, inArray, lt, notInArray, sql } from "drizzle-orm";
import { JOB_ENDPOINTS } from "@/app/v1/_lib/video/types";
import { usageCostHourly, usageLedger } from "@/drizzle/schema";
import { LEDGER_BILLING_CONDITION } from "./ledger-conditions";

export type CostScope = typeof usageCostHourly.$inferSelect.scope;

const HOUR_MS = 60 * 60 * 1000;

/**
 * A whole UTC hour can be charged at its start for every window that doesn't
 * split it. Replace each split hour (even one shared by several boundaries)
 * with its original rows exactly once. Keep the range predicates outside so
 * Postgres can push them into the UNION branches. No edges for all-time sums.
 */
export function costRows(
  scope: CostScope,
  owner: number | string | number[] | string[],
  bounds: (Date | null)[]
) {
  const column = scope === "provider" ? "finalProviderId" : scope === "user" ? "userId" : "key";
  const ledgerOwner = usageLedger[column];
  const bucketOwner = Array.isArray(owner)
    ? inArray(usageCostHourly.owner, owner.map(String))
    : eq(usageCostHourly.owner, String(owner));
  const hours = new Set<number>();
  for (const bound of bounds) {
    if (!bound) continue;
    const time = bound.getTime();
    if (time % HOUR_MS !== 0) hours.add(Math.floor(time / HOUR_MS) * HOUR_MS);
  }
  const split = Array.from(hours, (ms) => new Date(ms));
  const queries = [
    sql`
    SELECT ${usageCostHourly.owner}, ${usageCostHourly.bucket} AS created_at,
           ${usageCostHourly.costUsd}, ${usageCostHourly.isJob}
    FROM ${usageCostHourly}
    WHERE ${eq(usageCostHourly.scope, scope)} AND ${bucketOwner}
      ${split.length ? sql`AND ${notInArray(usageCostHourly.bucket, split)}` : sql``}
  `,
  ];
  for (const start of split) {
    queries.push(sql`
      SELECT CAST(${ledgerOwner} AS varchar), ${usageLedger.createdAt}, ${usageLedger.costUsd},
             ${inArray(usageLedger.endpoint, JOB_ENDPOINTS)} AS is_job
      FROM ${usageLedger}
      WHERE ${Array.isArray(owner) ? inArray(ledgerOwner, owner) : eq(ledgerOwner, owner)}
        AND ${LEDGER_BILLING_CONDITION}
        AND ${gte(usageLedger.createdAt, start)}
        AND ${lt(usageLedger.createdAt, new Date(start.getTime() + HOUR_MS))}
    `);
  }
  return sql`(${sql.join(queries, sql` UNION ALL `)}) AS costs`;
}

import { sql } from "drizzle-orm";
import { db } from "@/drizzle/db";
import { keys, providers } from "@/drizzle/schema";
import { logger } from "@/lib/logger";
import { getTimeRangeForPeriod, type TimeRange } from "@/lib/rate-limit/time-utils";
import type { CostAlertData } from "@/lib/webhook";
import { sumLedgerAlertCostsByOwner } from "@/repository/usage-ledger";

const PERIODS = [
  { period: "5h", field: "limit5h", label: "5小时" },
  { period: "weekly", field: "limitWeek", label: "本周" },
  { period: "monthly", field: "limitMonth", label: "本月" },
] as const;

type AlertPeriod = (typeof PERIODS)[number];
type Target = { id: number; name: string } & Partial<Record<AlertPeriod["field"], string | null>>;

async function collectAlerts<T extends Target>(
  type: CostAlertData["targetType"],
  targets: T[],
  periods: readonly AlertPeriod[],
  ownerFor: (target: T) => string | number,
  readCosts: (ranges: TimeRange[]) => Promise<Map<string, number[]>>,
  threshold: number
): Promise<CostAlertData[]> {
  const active = periods.filter(({ field }) =>
    targets.some((target) => parseFloat(target[field] ?? "") > 0)
  );
  if (!active.length) return [];
  const ranges = await Promise.all(active.map(({ period }) => getTimeRangeForPeriod(period)));
  const costsByOwner = await readCosts(ranges);
  const alerts: CostAlertData[] = [];
  // Keep selection order (keys before providers, periods within each owner): the
  // scheduled queue still sends only the first matching alert.
  for (const target of targets) {
    const costs = costsByOwner.get(String(ownerFor(target)));
    active.forEach(({ field, label }, index) => {
      const quotaLimit = parseFloat(target[field] ?? "");
      const currentCost = costs?.[index] ?? 0;
      if (quotaLimit > 0 && currentCost >= quotaLimit * threshold) {
        alerts.push({
          targetType: type,
          targetName: target.name,
          targetId: target.id,
          currentCost,
          quotaLimit,
          threshold,
          period: label,
        });
      }
    });
  }
  return alerts;
}

async function checkUserQuotas(threshold: number): Promise<CostAlertData[]> {
  try {
    const targets = await db
      .select({
        id: keys.id,
        key: keys.key,
        name: keys.name,
        limit5h: keys.limit5hUsd,
        limitWeek: keys.limitWeeklyUsd,
        limitMonth: keys.limitMonthlyUsd,
      })
      .from(keys)
      .where(
        sql`${keys.limit5hUsd} > 0 OR ${keys.limitWeeklyUsd} > 0 OR ${keys.limitMonthlyUsd} > 0`
      );
    // The existing alert is key-scoped (not user-scoped), and the ledger uses
    // the stored key as its owner. Do not copy it into any alert or error log.
    return await collectAlerts(
      "user",
      targets,
      PERIODS,
      (target) => target.key,
      (ranges) =>
        sumLedgerAlertCostsByOwner("key", targets.map(({ key }) => key).filter(Boolean), ranges),
      threshold
    );
  } catch {
    // Driver errors can include the query parameters (key credentials).
    logger.error({ action: "check_user_quotas_error" });
    return [];
  }
}

async function checkProviderQuotas(threshold: number): Promise<CostAlertData[]> {
  try {
    const targets = await db
      .select({
        id: providers.id,
        name: providers.name,
        limitWeek: providers.limitWeeklyUsd,
        limitMonth: providers.limitMonthlyUsd,
      })
      .from(providers)
      .where(sql`${providers.limitWeeklyUsd} > 0 OR ${providers.limitMonthlyUsd} > 0`);
    return await collectAlerts(
      "provider",
      targets,
      [PERIODS[1], PERIODS[2]],
      (target) => target.id,
      (ranges) =>
        sumLedgerAlertCostsByOwner(
          "provider",
          targets.map(({ id }) => id),
          ranges
        ),
      threshold
    );
  } catch {
    logger.error({ action: "check_provider_quotas_error" });
    return [];
  }
}

/** Read costs for notifications only; these windows do not apply enforcement resets. */
export async function generateCostAlerts(threshold: number): Promise<CostAlertData[]> {
  logger.info({ action: "generate_cost_alerts", threshold });
  const alerts = await checkUserQuotas(threshold);
  alerts.push(...(await checkProviderQuotas(threshold)));
  logger.info({ action: "cost_alerts_generated", count: alerts.length });
  return alerts;
}

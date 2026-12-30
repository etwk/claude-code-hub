import "server-only";

import { logger } from "@/lib/logger";
import { getDailyQuotaDisplayWindow } from "@/lib/rate-limit/time-utils";
import { resolveSystemTimezone } from "@/lib/utils/timezone";
import { sumUserCostInTimeRangeBatch } from "@/repository/statistics";
import type { UserDisplay } from "@/types/user";
import type { UserQuotaSnapshot } from "../_components/types";

const WINDOW_BATCH_SIZE = 500;

type QuotaUser = Pick<
  UserDisplay,
  "id" | "rpm" | "dailyQuota" | "dailyResetTime" | "dailyResetMode" | "costResetAt"
>;

// Only used by the admin page after its session check and admin-only user listing.
export async function getUserQuotaSnapshots(
  users: readonly QuotaUser[]
): Promise<Map<number, UserQuotaSnapshot>> {
  const snapshots = new Map<number, UserQuotaSnapshot>();
  if (users.length === 0) return snapshots;
  const timezone = users.some((user) => user.dailyResetMode !== "rolling")
    ? await resolveSystemTimezone()
    : "UTC";
  const now = new Date();
  for (let offset = 0; offset < users.length; offset += WINDOW_BATCH_SIZE) {
    const batch = users.slice(offset, offset + WINDOW_BATCH_SIZE).map((user) => {
      const { startTime, endTime, resetAt } = getDailyQuotaDisplayWindow(
        now,
        user.dailyResetTime ?? "00:00",
        user.dailyResetMode ?? "fixed",
        timezone
      );
      const effectiveStart =
        user.costResetAt instanceof Date && user.costResetAt > startTime
          ? user.costResetAt
          : startTime;
      return { user, userId: user.id, startTime: effectiveStart, endTime, resetAt };
    });

    try {
      // Submit chunks serially; a failed batch leaves quota unavailable, not zero.
      const costs = await sumUserCostInTimeRangeBatch(batch);
      for (const { user, userId, resetAt } of batch) {
        const current = costs.get(userId);
        if (current === undefined) continue;
        snapshots.set(userId, {
          // RPM is a live sliding counter; the display has always reported zero.
          rpm: { current: 0, limit: user.rpm, window: "per_minute" },
          dailyCost: { current, limit: user.dailyQuota, resetAt },
        });
      }
    } catch (error) {
      logger.error("Failed to fetch admin quota usage batch:", error);
    }
  }
  return snapshots;
}

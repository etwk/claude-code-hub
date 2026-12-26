import "server-only";

import { and, eq, isNull, sql } from "drizzle-orm";
import { videoModelId, videoProviderId } from "@/app/v1/_lib/video/config";
import { db } from "@/drizzle/db";
import { keys, users } from "@/drizzle/schema";
import { clearUserCostCache } from "@/lib/redis/cost-cache-cleanup";
import { invalidateCachedUser } from "@/lib/security/api-key-auth-cache";
import { LEDGER_BILLING_CONDITION } from "@/repository/_shared/ledger-conditions";

const RESET_BATCH_SIZE = 1000;

export async function findUserStatisticsResetKeyIds(userId: number): Promise<number[]> {
  const userKeys = await db
    .select({ id: keys.id })
    .from(keys)
    .where(and(eq(keys.userId, userId), isNull(keys.deletedAt)));
  return userKeys.map((key) => key.id);
}

export class UserStatisticsResetError extends Error {
  constructor(
    readonly code: string,
    readonly progress: {
      deletedMessageRequests: number;
      deletedUsageLedger: number;
    } = { deletedMessageRequests: 0, deletedUsageLedger: 0 }
  ) {
    super(code);
    this.name = "UserStatisticsResetError";
  }
}

function affectedRows(result: unknown): number {
  if (Array.isArray(result)) return result.length;
  if (!result || typeof result !== "object") return 0;
  const count =
    (result as { count?: unknown; rowCount?: unknown }).count ??
    (result as { rowCount?: unknown }).rowCount;
  return count === undefined ? 0 : Number(count);
}

function firstRow(result: unknown): Record<string, unknown> | undefined {
  if (Array.isArray(result)) return result[0] as Record<string, unknown> | undefined;
  if (result && typeof result === "object" && Symbol.iterator in result) {
    return Array.from(result as Iterable<Record<string, unknown>>)[0];
  }
  return undefined;
}

async function deleteMessageRequestBatch(userId: number, cutoff: string): Promise<number> {
  return db.transaction(async (tx) => {
    const result = await tx.execute(sql`
      WITH doomed AS (
        SELECT id
        FROM message_request
        WHERE user_id = ${userId}
          AND (created_at IS NULL OR created_at <= ${cutoff})
        LIMIT ${RESET_BATCH_SIZE}
        FOR UPDATE SKIP LOCKED
      )
      DELETE FROM message_request mr
      USING doomed
      WHERE mr.id = doomed.id
      RETURNING 1
    `);
    return affectedRows(result);
  });
}

async function deleteUsageLedgerBatch(userId: number, cutoff: string): Promise<number> {
  return db.transaction(async (tx) => {
    const result = await tx.execute(sql`
      WITH doomed AS (
        SELECT id
        FROM usage_ledger
        WHERE user_id = ${userId}
          AND created_at <= ${cutoff}
        LIMIT ${RESET_BATCH_SIZE}
        FOR UPDATE SKIP LOCKED
      )
      DELETE FROM usage_ledger ul
      USING doomed
      WHERE ul.id = doomed.id
      RETURNING 1
    `);
    return affectedRows(result);
  });
}

async function hasRemainingRows(
  table: "message_request" | "usage_ledger",
  userId: number,
  cutoff: string
): Promise<boolean> {
  const tableName =
    table === "message_request" ? sql.raw("message_request") : sql.raw("usage_ledger");
  const cutoffPredicate =
    table === "message_request"
      ? sql`(created_at IS NULL OR created_at <= ${cutoff})`
      : sql`created_at <= ${cutoff}`;
  const result = await db.execute(sql`
    SELECT EXISTS (
      SELECT 1 FROM ${tableName}
      WHERE user_id = ${userId}
        AND ${cutoffPredicate}
    ) AS "exists"
  `);
  return firstRow(result)?.exists === true;
}

async function drainTable(input: {
  table: "message_request" | "usage_ledger";
  userId: number;
  cutoff: string;
  onProgress?: (deleted: number) => Promise<void>;
}): Promise<number> {
  let deleted = 0;
  try {
    while (true) {
      const batchDeleted =
        input.table === "message_request"
          ? await deleteMessageRequestBatch(input.userId, input.cutoff)
          : await deleteUsageLedgerBatch(input.userId, input.cutoff);
      deleted += batchDeleted;
      if (batchDeleted > 0) {
        await input.onProgress?.(deleted);
      }
      if (batchDeleted < RESET_BATCH_SIZE) break;
    }

    if (!(await hasRemainingRows(input.table, input.userId, input.cutoff))) {
      return deleted;
    }
    throw new UserStatisticsResetError(
      "USER_STATISTICS_RESET_ROWS_LOCKED",
      input.table === "message_request"
        ? { deletedMessageRequests: deleted, deletedUsageLedger: 0 }
        : { deletedMessageRequests: 0, deletedUsageLedger: deleted }
    );
  } catch (error) {
    if (error instanceof UserStatisticsResetError) throw error;
    throw new UserStatisticsResetError(
      "USER_STATISTICS_RESET_OPERATION_FAILED",
      input.table === "message_request"
        ? { deletedMessageRequests: deleted, deletedUsageLedger: 0 }
        : { deletedMessageRequests: 0, deletedUsageLedger: deleted }
    );
  }
}

// A job's submission time and upstream completion time aren't its billing time.
// A settlement during the queued reset can inherit a pre-reset expiry. Re-anchor
// surviving jobs to the first billable charge (ordinary or video) in each
// scope. Only the first five hours can overlap a pre-reset fixed window.
function resetVideoWindows(userId: number, start: string, end: string) {
  return sql`
    WITH charges AS (
      SELECT request_id,
        min(created_at) OVER () AS first_user,
        min(created_at) OVER (PARTITION BY key) AS first_key
      FROM usage_ledger
      WHERE user_id = ${userId} AND created_at > ${start} AND created_at <= ${end}
        AND cost_usd > 0 AND ${LEDGER_BILLING_CONDITION}
    ), affected AS (
      SELECT j.id, c.first_user, c.first_key
      FROM video_jobs j
      LEFT JOIN charges c ON c.request_id = j.request_id
      WHERE j.user_id = ${userId} AND j.status = 'completed'
        AND (j.user_5h_until BETWEEN ${start} AND ${end}
          OR j.key_5h_until BETWEEN ${start} AND ${end})
    )
    UPDATE video_jobs j SET
      user_5h_until = CASE WHEN j.user_5h_until BETWEEN ${start} AND ${end}
        THEN a.first_user + interval '5 hours'
        ELSE j.user_5h_until END,
      key_5h_until = CASE WHEN j.key_5h_until BETWEEN ${start} AND ${end}
        THEN a.first_key + interval '5 hours'
        ELSE j.key_5h_until END
    FROM affected a WHERE j.id = a.id
  `;
}

export async function executeUserStatisticsReset(
  input: {
    userId: number;
    requestedAt: string;
  },
  onProgress?: (progress: {
    deletedMessageRequests: number;
    deletedUsageLedger: number;
  }) => Promise<void>
): Promise<{ deletedMessageRequests: number; deletedUsageLedger: number }> {
  const cutoffMs = Date.parse(input.requestedAt);
  if (!Number.isFinite(cutoffMs)) {
    throw new UserStatisticsResetError("USER_STATISTICS_RESET_INVALID_CUTOFF");
  }
  // Raw Drizzle SQL has no timestamp column encoder for postgres-js parameters.
  const cutoff = new Date(cutoffMs).toISOString();

  let deletedMessageRequests = 0;
  let deletedUsageLedger = 0;
  try {
    deletedMessageRequests = await drainTable({
      table: "message_request",
      userId: input.userId,
      cutoff,
      onProgress: async (deleted) => {
        deletedMessageRequests = deleted;
        await onProgress?.({ deletedMessageRequests, deletedUsageLedger });
      },
    });
    deletedUsageLedger = await drainTable({
      table: "usage_ledger",
      userId: input.userId,
      cutoff,
      onProgress: async (deleted) => {
        deletedUsageLedger = deleted;
        await onProgress?.({ deletedMessageRequests, deletedUsageLedger });
      },
    });
  } catch (error) {
    if (error instanceof UserStatisticsResetError) {
      throw new UserStatisticsResetError(error.code, {
        deletedMessageRequests: Math.max(
          deletedMessageRequests,
          error.progress.deletedMessageRequests
        ),
        deletedUsageLedger: Math.max(deletedUsageLedger, error.progress.deletedUsageLedger),
      });
    }
    if (deletedMessageRequests > 0 || deletedUsageLedger > 0) {
      throw new UserStatisticsResetError("USER_STATISTICS_RESET_OPERATION_FAILED", {
        deletedMessageRequests,
        deletedUsageLedger,
      });
    }
    throw error;
  }

  try {
    const userKeys = await db
      .select({ id: keys.id, key: keys.key })
      .from(keys)
      .where(and(eq(keys.userId, input.userId), isNull(keys.deletedAt)));

    const resetMarkers = (connection: Pick<typeof db, "update">) =>
      connection
        .update(users)
        .set({
          costResetAt: sql`CASE WHEN ${users.costResetAt} IS NULL OR ${users.costResetAt} <= ${cutoff} THEN NULL ELSE ${users.costResetAt} END`,
          limit5hCostResetAt: sql`CASE WHEN ${users.limit5hCostResetAt} IS NULL OR ${users.limit5hCostResetAt} <= ${cutoff} THEN NULL ELSE ${users.limit5hCostResetAt} END`,
          updatedAt: new Date(),
        })
        .where(and(eq(users.id, input.userId), isNull(users.deletedAt)));
    if (videoProviderId() && videoModelId()) {
      await db.transaction(async (tx) => {
        // Serialize with the user lock taken by reservation and settlement.
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtext('video:user'), ${input.userId})`
        );
        const lastExpiry = new Date(cutoffMs + 5 * 60 * 60 * 1000).toISOString();
        await tx.execute(resetVideoWindows(input.userId, cutoff, lastExpiry));
        await resetMarkers(tx);
      });
    } else {
      await resetMarkers(db);
    }
    await invalidateCachedUser(input.userId);

    const cacheResult = await clearUserCostCache({
      userId: input.userId,
      keyIds: userKeys.map((key) => key.id),
      keyHashes: userKeys.map((key) => key.key),
      includeActiveSessions: false,
      allowWhenRateLimitDisabled: true,
      preserveFixed5hCostKeys: true,
    });
    if (!cacheResult || cacheResult.cleanupFailed) {
      throw new UserStatisticsResetError("USER_STATISTICS_RESET_CACHE_CLEANUP_FAILED");
    }
  } catch (error) {
    throw new UserStatisticsResetError(
      error instanceof UserStatisticsResetError
        ? error.code
        : "USER_STATISTICS_RESET_OPERATION_FAILED",
      {
        deletedMessageRequests,
        deletedUsageLedger,
      }
    );
  }

  return { deletedMessageRequests, deletedUsageLedger };
}

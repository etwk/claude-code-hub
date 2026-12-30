import "server-only";

import { randomUUID } from "node:crypto";
import { and, asc, count, desc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { db } from "@/drizzle/db";
import { videoJobs } from "@/drizzle/schema";
import { COST_SCALE, Decimal } from "@/lib/utils/currency";
import { resolveSystemTimezone } from "@/lib/utils/timezone";
import { checkVideoQuota, settleVideo } from "./costs";
import {
  JOB_WORDS,
  type JobKind,
  type VideoActor,
  VideoError,
  type VideoJob,
  type VideoMetadata,
  type VideoQuote,
  type VideoUpdate,
} from "./types";

type JobRow = typeof videoJobs.$inferSelect;
type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

const outstanding = sql`${videoJobs.status} IN ('queued', 'in_progress')`;
const available = sql<boolean>`(${videoJobs.submissionUntil} IS NULL OR ${videoJobs.submissionUntil} <= now())`;
// Longer than the upload deadline. A crashed process must not block a same-key retry forever.
const leaseEnd = sql`now() + interval '15 minutes'`;

function seconds(date: Date): number {
  return Math.floor(date.getTime() / 1000);
}

// Only the call holding the POST/DELETE lease may ever receive its token.
function toJob(row: JobRow, submissionToken?: string): VideoJob {
  return {
    id: row.id,
    kind: row.kind,
    userId: row.userId,
    keyId: row.keyId,
    providerId: row.providerId,
    model: row.model,
    upstreamId: row.upstreamId,
    status: row.status,
    progress: row.progress,
    cancelled: row.cancelled,
    seconds: row.seconds,
    size: row.size,
    deliveredSeconds: row.deliveredSeconds === null ? undefined : Number(row.deliveredSeconds),
    costUsd: row.costUsd,
    costMultiplier: Number(row.costMultiplier),
    groupCostMultiplier: Number(row.groupCostMultiplier),
    createdAt: seconds(row.createdAt),
    completedAt: row.completedAt && seconds(row.completedAt),
    expiresAt: row.expiresAt && seconds(row.expiresAt),
    submissionToken,
  };
}

function conflict(kind: JobKind): never {
  const { item } = JOB_WORDS[kind];
  throw new VideoError(409, `Use a new Idempotency-Key for this ${item}.`, "idempotency_conflict");
}

function busy(kind: JobKind): never {
  const { item } = JOB_WORDS[kind];
  throw new VideoError(409, `Another request for this ${item} is in progress.`, `${kind}_busy`);
}

// A song is billed on what it delivered, at its hold's rate per second of its cap. The upstream
// reply is checked to deliver no more than the cap, so the charge never exceeds the hold.
function deliveredCost(row: JobRow, delivered: number): string {
  return new Decimal(row.costUsd)
    .times(delivered)
    .div(row.seconds)
    .toDecimalPlaces(COST_SCALE, Decimal.ROUND_DOWN)
    .toFixed(COST_SCALE);
}

/** Unfinished jobs of one kind a user may have at once, across keys. */
export const MAX_OUTSTANDING_JOBS = 4;

// Serialize admission across all keys of a user and all users of a provider. Settlement
// takes the same locks so no budget check can miss both a hold and its ledger entry.
async function lockBudget(tx: Transaction, providerId: number, userId: number) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('video:provider'), ${providerId})`);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('video:user'), ${userId})`);
}

type RequestedSpec = Required<Pick<VideoMetadata, "seconds" | "size">>;

// Includes reservations where POST succeeded upstream but we never received its ID.
// Check the effective dimensions of the outgoing request before releasing its last bytes.
async function leaseExisting(
  tx: Transaction,
  actor: VideoActor,
  id: string,
  requested: RequestedSpec,
  submissionToken: string
) {
  const [existing] = await tx
    .select({
      row: videoJobs,
      available,
      // The provider may have released the idempotency key before our next poll.
      expiring: sql<boolean>`${videoJobs.expiresAt} <= ${leaseEnd} OR
        ${videoJobs.lastObservedAt} <= now() - interval '23 hours'`,
    })
    .from(videoJobs)
    .where(eq(videoJobs.id, id))
    .for("update");
  if (!existing) return null;
  const { row } = existing;
  const raw = requested.seconds;
  const duration = typeof raw === "string" && /^\+?\d+$/.test(raw.trim()) ? Number(raw) : raw;
  if (
    row.userId !== actor.user.id ||
    row.keyId !== actor.key.id ||
    row.providerId !== actor.provider.id ||
    row.model !== actor.model ||
    row.deletedAt ||
    row.deleteRequested ||
    existing.expiring ||
    row.kind !== actor.kind
  ) {
    conflict(actor.kind);
  }
  if (row.seconds !== duration || row.size !== requested.size.trim().toLowerCase()) {
    const original =
      row.kind === "music"
        ? `max_seconds=${row.seconds} and output_format=${row.size}`
        : `seconds=${row.seconds} and size=${row.size}`;
    throw new VideoError(
      409,
      `Retry with the original ${original} explicitly, or use a new Idempotency-Key.`,
      "idempotency_conflict"
    );
  }
  if (!existing.available) busy(actor.kind);
  await tx
    .update(videoJobs)
    .set({ submissionToken, submissionUntil: leaseEnd, retried: true })
    .where(eq(videoJobs.id, id));
  return toJob(row, submissionToken);
}

export async function reserveJob(
  actor: VideoActor,
  id: string,
  admission: VideoQuote | (RequestedSpec & { quote: () => Promise<VideoQuote> })
): Promise<VideoJob> {
  const userId = actor.user.id;
  const keyId = actor.key.id;
  const providerId = actor.provider.id;
  const submissionToken = randomUUID();
  if ("quote" in admission) {
    const replay = await db.transaction((tx) =>
      leaseExisting(tx, actor, id, admission, submissionToken)
    );
    if (replay) return replay;
  }
  // No transaction spans the rules or price fetch. A concurrent submit can win
  // during that fetch, so re-check under the normal admission locks before insert.
  const quote = "quote" in admission ? await admission.quote() : admission;
  const timezone = await resolveSystemTimezone();
  return db.transaction(async (tx) => {
    await lockBudget(tx, providerId, userId);
    const replay = await leaseExisting(tx, actor, id, quote, submissionToken);
    if (replay) return replay;

    const [held] = await tx
      .select({ count: count() })
      .from(videoJobs)
      .where(and(eq(videoJobs.userId, userId), eq(videoJobs.kind, actor.kind), outstanding));
    if (held.count >= MAX_OUTSTANDING_JOBS) {
      throw new VideoError(
        429,
        `Too many outstanding ${JOB_WORDS[actor.kind].items}.`,
        "queue_full"
      );
    }
    await checkVideoQuota(tx, actor, quote, timezone);
    const [row] = await tx
      .insert(videoJobs)
      .values({
        id,
        kind: actor.kind,
        userId,
        keyId,
        providerId,
        model: actor.model,
        seconds: quote.seconds,
        size: quote.size,
        costUsd: quote.costUsd,
        costMultiplier: String(quote.costMultiplier ?? 1),
        groupCostMultiplier: String(quote.groupCostMultiplier ?? 1),
        submissionToken,
        submissionUntil: leaseEnd,
      })
      .onConflictDoNothing()
      .returning();
    if (!row) conflict(actor.kind);
    return toJob(row, submissionToken);
  });
}

function identity(job: VideoJob) {
  return and(
    eq(videoJobs.id, job.id),
    eq(videoJobs.userId, job.userId),
    eq(videoJobs.keyId, job.keyId),
    eq(videoJobs.providerId, job.providerId),
    eq(videoJobs.model, job.model),
    isNull(videoJobs.deletedAt)
  );
}

export async function rejectSubmission(job: VideoJob): Promise<void> {
  if (!job.submissionToken) return;
  // Rejection of a retry says nothing about whether an earlier POST was accepted.
  await db
    .delete(videoJobs)
    .where(
      and(
        identity(job),
        eq(videoJobs.submissionToken, job.submissionToken),
        isNull(videoJobs.upstreamId),
        eq(videoJobs.retried, false)
      )
    );
}

export async function releaseSubmission(job: VideoJob): Promise<void> {
  if (!job.submissionToken) return;
  await db
    .update(videoJobs)
    .set({ submissionToken: null, submissionUntil: null })
    .where(and(eq(videoJobs.id, job.id), eq(videoJobs.submissionToken, job.submissionToken)));
}

export async function updateJob(job: VideoJob, update: VideoUpdate): Promise<VideoJob> {
  const { current, afterCommit } = await db.transaction(async (tx) => {
    if (update.status === "completed") await lockBudget(tx, job.providerId, job.userId);
    const [row] = await tx.select().from(videoJobs).where(identity(job)).for("update");
    if (!row) throw new VideoError(404, `${JOB_WORDS[job.kind].Item} not found.`, "not_found");
    if (job.submissionToken && job.submissionToken !== row.submissionToken) busy(row.kind);
    if (row.upstreamId === null && !job.submissionToken) busy(row.kind);
    if (row.upstreamId !== null && row.upstreamId !== update.id) conflict(row.kind);
    if (row.status === "completed" || row.status === "failed") {
      return { current: toJob(row, job.submissionToken) };
    }

    const status =
      row.status === "in_progress" && update.status === "queued" ? row.status : update.status;
    const terminal = status === "completed" || status === "failed";
    const current: VideoJob = {
      ...toJob(row, job.submissionToken),
      upstreamId: update.id,
      status,
      progress: status === "completed" ? 100 : Math.max(row.progress, update.progress),
      cancelled: status === "failed" && update.cancelled === true,
      completedAt: terminal ? (update.completedAt ?? seconds(new Date())) : null,
      expiresAt: update.expiresAt ?? (row.expiresAt && seconds(row.expiresAt)),
    };
    let billed = row;
    if (status === "completed" && row.kind === "music") {
      const delivered = update.deliveredSeconds;
      if (delivered === undefined) throw new Error("A completed song needs its delivered seconds.");
      billed = {
        ...row,
        costUsd: deliveredCost(row, delivered),
        deliveredSeconds: String(delivered),
      };
      current.costUsd = billed.costUsd;
      current.deliveredSeconds = delivered;
    }
    const settlement = status === "completed" ? await settleVideo(tx, billed) : undefined;
    await tx
      .update(videoJobs)
      .set({
        costUsd: billed.costUsd,
        deliveredSeconds: billed.deliveredSeconds,
        upstreamId: current.upstreamId,
        status,
        progress: current.progress,
        cancelled: current.cancelled,
        completedAt: current.completedAt === null ? null : new Date(current.completedAt * 1000),
        expiresAt: current.expiresAt === null ? null : new Date(current.expiresAt * 1000),
        requestId: settlement?.requestId,
        ...settlement?.anchors,
        lastObservedAt: sql`now()`,
      })
      .where(eq(videoJobs.id, row.id));
    return { current, afterCommit: settlement?.afterCommit };
  });
  await afterCommit?.();
  return current;
}

// Deletion can release the upstream idempotency key before we observe its response.
// Fence future POST replays even if DELETE times out; a second DELETE is still safe.
export async function beginDelete(job: VideoJob) {
  const submissionToken = randomUUID();
  return db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(videoJobs)
      .where(and(identity(job), isNotNull(videoJobs.upstreamId), available))
      .for("update");
    if (!row) busy(job.kind);
    await tx
      .update(videoJobs)
      .set({ deleteRequested: true, submissionToken, submissionUntil: leaseEnd })
      .where(eq(videoJobs.id, job.id));
    return { ...toJob(row, submissionToken), canRestoreDelete: !row.deleteRequested };
  });
}

// A definite refusal invalidates only this attempt, not an earlier ambiguous DELETE.
export async function restoreDelete(job: VideoJob & { canRestoreDelete?: boolean }): Promise<void> {
  if (!job.canRestoreDelete || !job.submissionToken) return;
  await db
    .update(videoJobs)
    .set({ deleteRequested: false })
    .where(and(identity(job), eq(videoJobs.submissionToken, job.submissionToken)));
}

export async function removeJob(job: VideoJob): Promise<void> {
  if (!job.submissionToken) busy(job.kind);
  // A DELETE response is not proof of failure. Require a terminal observation first.
  const [row] = await db
    .update(videoJobs)
    .set({ deletedAt: sql`now()` })
    .where(
      and(
        identity(job),
        inArray(videoJobs.status, ["completed", "failed"]),
        eq(videoJobs.deleteRequested, true),
        eq(videoJobs.submissionToken, job.submissionToken)
      )
    )
    .returning({ id: videoJobs.id });
  if (!row) busy(job.kind);
}

function visibleTo(actor: VideoActor) {
  return and(
    eq(videoJobs.kind, actor.kind),
    eq(videoJobs.userId, actor.user.id),
    eq(videoJobs.keyId, actor.key.id),
    eq(videoJobs.providerId, actor.provider.id),
    eq(videoJobs.model, actor.model),
    isNotNull(videoJobs.upstreamId),
    isNull(videoJobs.deletedAt),
    sql`(${videoJobs.expiresAt} IS NULL OR ${videoJobs.expiresAt} > now())`
  );
}

export async function findJob(actor: VideoActor, id: string): Promise<VideoJob | null> {
  const [row] = await db
    .select()
    .from(videoJobs)
    .where(and(visibleTo(actor), eq(videoJobs.id, id)));
  return row ? toJob(row) : null;
}

export async function listJobs(
  actor: VideoActor,
  after: string | null,
  limit: number,
  order: "asc" | "desc"
): Promise<VideoJob[]> {
  const sort = order === "asc" ? asc : desc;
  const cursor = after
    ? db
        .select({ createdAt: videoJobs.createdAt, id: videoJobs.id })
        .from(videoJobs)
        .where(and(visibleTo(actor), eq(videoJobs.id, after)))
    : undefined;
  const rows = await db
    .select()
    .from(videoJobs)
    .where(
      and(
        visibleTo(actor),
        cursor &&
          sql`(${videoJobs.createdAt}, ${videoJobs.id}) ${order === "asc" ? sql`>` : sql`<`} ${cursor}`
      )
    )
    .orderBy(sort(videoJobs.createdAt), sort(videoJobs.id))
    .limit(limit);
  return rows.map((row) => toJob(row));
}

// Only a provider-confirmed not_found can retire a stale bound hold. Recheck age,
// status and binding in case another poll has since observed progress or settled it.
export async function retireMissingJob(job: VideoJob): Promise<void> {
  if (!job.upstreamId) return;
  await db
    .update(videoJobs)
    .set({ status: "failed", deletedAt: sql`now()`, submissionToken: null, submissionUntil: null })
    .where(
      and(
        identity(job),
        eq(videoJobs.upstreamId, job.upstreamId),
        outstanding,
        available,
        sql`${videoJobs.lastObservedAt} <= now() - interval '48 hours'`
      )
    );
}

export async function pendingJobs(limit: number): Promise<VideoJob[]> {
  return db.transaction(async (tx) => {
    // Only unbound POSTs lack a provider ID to poll after the client retry window.
    const stale = await tx
      .select({ id: videoJobs.id })
      .from(videoJobs)
      .where(
        and(
          outstanding,
          available,
          isNull(videoJobs.upstreamId),
          sql`${videoJobs.lastObservedAt} <= now() - interval '24 hours'`
        )
      )
      .orderBy(videoJobs.lastObservedAt)
      .limit(limit)
      .for("update", { skipLocked: true });
    if (stale.length) {
      await tx
        .update(videoJobs)
        .set({
          status: "failed",
          deletedAt: sql`now()`,
          submissionToken: null,
          submissionUntil: null,
        })
        .where(
          inArray(
            videoJobs.id,
            stale.map((row) => row.id)
          )
        );
    }
    const rows = await tx
      .select()
      .from(videoJobs)
      .where(
        and(outstanding, isNotNull(videoJobs.upstreamId), sql`${videoJobs.nextPollAt} <= now()`)
      )
      .orderBy(videoJobs.nextPollAt, videoJobs.id)
      .limit(limit)
      .for("update", { skipLocked: true });
    if (rows.length) {
      // Claim before network I/O. Rotate even unreachable jobs behind the rest of the
      // queue; leases also recover automatically if a worker dies mid-batch.
      await tx
        .update(videoJobs)
        .set({ nextPollAt: sql`now() + interval '2 minutes'` })
        .where(
          inArray(
            videoJobs.id,
            rows.map((row) => row.id)
          )
        );
    }
    return rows.map((row) => toJob(row));
  });
}

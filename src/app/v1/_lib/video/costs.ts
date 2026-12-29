import { and, eq, gte, inArray, type SQL, sql } from "drizzle-orm";
import { db } from "@/drizzle/db";
import { keys, messageRequest, providers, usageLedger, users, videoJobs } from "@/drizzle/schema";
import { PROVIDER_GROUP } from "@/lib/constants/provider.constants";
import { logger } from "@/lib/logger";
import { RateLimitService } from "@/lib/rate-limit";
import {
  clipStartByResetAt,
  resolveKeyCostResetAt,
  resolveUser5hCostResetAt,
} from "@/lib/rate-limit/cost-reset-utils";
import type { Fixed5hSnapshot } from "@/lib/rate-limit/service";
import { getTimeRangeForPeriodWithMode, type TimePeriod } from "@/lib/rate-limit/time-utils";
import { sanitizeMultiplier } from "@/lib/utils/cost-calculation";
import { COST_SCALE, Decimal } from "@/lib/utils/currency";
import { resolvePricingForModelRecords } from "@/lib/utils/pricing-resolution";
import { resolveBillingProviderGroups } from "@/lib/utils/provider-group";
import { LEDGER_BILLING_CONDITION } from "@/repository/_shared/ledger-conditions";
import { findLatestPriceByModel } from "@/repository/model-price";
import { getGroupCostMultiplier } from "@/repository/provider-groups";
import {
  JOB_ENDPOINTS,
  JOB_WORDS,
  type JobKind,
  type VideoActor,
  VideoError,
  type VideoQuote,
} from "./types";

type Transaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function priceData({ provider, model }: VideoActor) {
  const pricing = resolvePricingForModelRecords({
    provider,
    primaryModelName: model,
    primaryRecord: await findLatestPriceByModel(model),
    fallbackModelName: null,
    fallbackRecord: null,
  });
  return pricing?.priceData;
}

function priceUnavailable(kind: JobKind): VideoError {
  return new VideoError(
    503,
    `${JOB_WORDS[kind].service} pricing unavailable`,
    `${kind}_price_unavailable`
  );
}

export async function quoteVideo(
  actor: VideoActor,
  seconds: number,
  size: string,
  tier: string
): Promise<VideoQuote> {
  const rates = (await priceData(actor))?.video_cost_per_second;
  const rate = rates && !Array.isArray(rates) && Object.hasOwn(rates, tier) ? rates[tier] : null;
  return quote(actor, rate, seconds, size, tier);
}

/** A song is held at its cap and settled on the seconds it delivers, at one rate per second. */
export async function quoteMusic(
  actor: VideoActor,
  seconds: number,
  format: string
): Promise<VideoQuote> {
  return quote(actor, (await priceData(actor))?.music_cost_per_second, seconds, format, "music");
}

async function quote(
  { kind, key, provider }: VideoActor,
  rate: unknown,
  seconds: number,
  size: string,
  tier: string
): Promise<VideoQuote> {
  if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) {
    throw priceUnavailable(kind);
  }

  const groups = resolveBillingProviderGroups(
    provider.groupTag,
    key.providerGroup || PROVIDER_GROUP.DEFAULT
  );
  const costMultiplier = sanitizeMultiplier(provider.costMultiplier);
  const groupCostMultiplier = groups.length
    ? sanitizeMultiplier(await getGroupCostMultiplier(groups.join(",")))
    : 1;
  const cost = new Decimal(rate)
    .times(seconds)
    .times(costMultiplier)
    .times(groupCostMultiplier)
    .toDecimalPlaces(COST_SCALE);
  // Fail before dispatch if the bill cannot be represented in numeric(21, 15).
  if (cost.lte(0) || cost.gte(1_000_000)) throw priceUnavailable(kind);
  return {
    seconds,
    size,
    tier,
    costUsd: cost.toFixed(COST_SCALE),
    costMultiplier,
    groupCostMultiplier,
  };
}

// Settlement keeps the existing attribution key inside SQL, including for soft-deleted keys.
function ledgerKey(keyId: number, userId: number) {
  return sql<string>`(SELECT ${keys.key} FROM ${keys}
    WHERE ${eq(keys.id, keyId)} AND ${eq(keys.userId, userId)})`;
}

type BudgetReader = Pick<Transaction, "execute">;
type SharedOwner = Pick<VideoActor, "user" | "key">;
type Scope = "key" | "user" | "provider";

interface BudgetWindow {
  period: TimePeriod | "total";
  limit: number;
  start: Date | null;
  ordinaryUsd?: string;
}

interface BudgetHit {
  period: BudgetWindow["period"];
  limit: number;
  current: number;
}

/** One statement per constrained owner. A completion concurrent with admission
 * must be visible either as a hold or as a ledger entry, never neither/both.
 * Holds have no date filter: the eventual charge lands at settlement, even
 * when a reset occurred between submission and completion. */
async function checkBudget(
  tx: BudgetReader,
  windows: BudgetWindow[],
  ledgerOwner: SQL,
  jobOwner: SQL | undefined,
  costUsd: string | null
): Promise<BudgetHit | null> {
  let earliest = windows[0].start;
  const sums = windows.map(({ start, ordinaryUsd }, index) => {
    if (!start || (earliest && start < earliest)) earliest = start;
    const filter = start ? sql`FILTER (WHERE ${gte(usageLedger.createdAt, start)})` : sql``;
    const spent = sql`COALESCE(SUM(${usageLedger.costUsd}) ${filter}, 0) AS ${sql.identifier(`spent${index}`)}`;
    if (!ordinaryUsd || !start) return spent;
    // Keep settled jobs and live holds in the same SQL snapshot even if a
    // job completes after we read the Redis counter.
    return sql`${spent}, COALESCE(SUM(${usageLedger.costUsd}) FILTER (
      WHERE ${gte(usageLedger.createdAt, start)} AND ${inArray(usageLedger.endpoint, JOB_ENDPOINTS)}
    ), 0) AS fixed_videos`;
  });
  const active = inArray(videoJobs.status, ["queued", "in_progress"]);
  const ledgerFilter = and(
    ledgerOwner,
    LEDGER_BILLING_CONDITION,
    earliest ? gte(usageLedger.createdAt, earliest) : undefined
  );
  const [row] = await tx.execute<Record<string, string>>(sql`
    SELECT (SELECT COALESCE(SUM(${videoJobs.costUsd}), 0) FROM ${videoJobs}
            WHERE ${and(jobOwner, active)}) AS held,
           ${sql.join(sums, sql`, `)}
    FROM ${usageLedger}
    WHERE ${ledgerFilter}
  `);
  const held = new Decimal(row.held);
  for (const [i, { period, limit, ordinaryUsd }] of windows.entries()) {
    let spent = new Decimal(row[`spent${i}`]);
    if (ordinaryUsd) {
      // An ordinary request can start before its Redis window opens. Use the
      // larger ordinary subtotal, never the sum of two views of that charge.
      const floor = new Decimal(ordinaryUsd).plus(row.fixed_videos);
      if (floor.gt(spent)) spent = floor;
    }
    const current = held.plus(spent);
    // Ordinary requests need remaining headroom; a known quote may use it exactly.
    if (costUsd === null ? current.gte(limit) : current.plus(costUsd).gt(limit)) {
      return { period, current: current.toNumber(), limit };
    }
  }
  return null;
}

const FIXED_WINDOW_MS = 5 * 60 * 60 * 1000;

// A video can open a fixed window even if the worker dies before tracking it in
// Redis. Its expiry is written in the settlement transaction, never extended by
// later videos. With neither anchor, the old window expired: do not roll it.
async function fixedWindowEnd(
  tx: BudgetReader,
  scope: Scope,
  id: number,
  now: Date,
  resetAt: Date | null | undefined,
  includeOrdinary = false
): Promise<{ end: Date; videoUsd: string | null; ordinaryUsd?: string } | null> {
  const until = videoJobs[`${scope}5hUntil`];
  const cutoff = Math.max(now.getTime(), resetAt ? resetAt.getTime() + FIXED_WINDOW_MS : 0);
  // Ordinary ledger costs may still be awaiting their independent INCRBYFLOAT.
  // Reconcile only the absolute video component, never the combined ledger sum.
  const [row] = await tx.execute<{ expiry: string | null; videos: string }>(sql`
    SELECT MAX(${until}) AS expiry, COALESCE(SUM(${videoJobs.costUsd}), 0) AS videos
    FROM ${videoJobs}
    WHERE ${eq(videoJobs[`${scope}Id`], id)} AND ${videoJobs.status} = 'completed'
      AND ${until} > ${new Date(cutoff).toISOString()}
  `);
  const durable = row.expiry ? { end: new Date(row.expiry), videoUsd: String(row.videos) } : null;
  if (durable && !includeOrdinary) return durable;
  try {
    const cached = await RateLimitService.getFixed5hOrdinaryCost(id, scope);
    if (!cached || cached.end.getTime() <= cutoff) return durable;
    return {
      end: durable?.end ?? cached.end,
      videoUsd: durable?.videoUsd ?? null,
      ordinaryUsd: cached.ordinaryUsd === "0" ? undefined : cached.ordinaryUsd,
    };
  } catch {
    logger.warn("[Video] Fixed window cache unavailable", { scope, id });
    return durable;
  }
}

async function budgetHit(
  tx: BudgetReader,
  actor: SharedOwner & Partial<Pick<VideoActor, "provider">>,
  costUsd: string | null,
  timezone?: string
): Promise<BudgetHit | null> {
  const { key, user, provider } = actor;
  const keyReset = resolveKeyCostResetAt(key.costResetAt, user.costResetAt);
  for (const scope of ["key", "user", "provider"] as const) {
    const owner = actor[scope];
    if (!owner) continue;
    const resetAt = scope === "key" ? keyReset : scope === "user" ? user.costResetAt : null;
    const windows: BudgetWindow[] = [];
    const limits: Record<TimePeriod, number | null | undefined> = {
      "5h": owner.limit5hUsd,
      daily: scope === "user" ? user.dailyQuota : actor[scope]?.limitDailyUsd,
      weekly: owner.limitWeeklyUsd,
      monthly: owner.limitMonthlyUsd,
    };
    for (const period of ["5h", "daily", "weekly", "monthly"] as const) {
      const limit = limits[period];
      if (!limit || limit <= 0) continue;
      const mode = period === "5h" ? owner.limit5hResetMode : owner.dailyResetMode;
      const reset =
        period === "5h" && scope === "user"
          ? resolveUser5hCostResetAt(resetAt, user.limit5hCostResetAt)
          : resetAt;
      if (period === "5h" && mode === "fixed") {
        const now = new Date();
        const anchor = await fixedWindowEnd(tx, scope, owner.id, now, reset, true);
        // Redis and SQL both supply absolute millisecond deadlines.
        const firstCharge = anchor ? new Date(anchor.end.getTime() - FIXED_WINDOW_MS) : now;
        if (costUsd === null && anchor?.videoUsd != null) {
          await RateLimitService.restoreFixed5hCost(scope, owner.id, {
            usageUsd: anchor.videoUsd,
            expiresAtMs: anchor.end.getTime(),
          });
        }
        windows.push({
          period,
          start: clipStartByResetAt(firstCharge, reset),
          limit,
          ordinaryUsd: anchor?.ordinaryUsd,
        });
        continue;
      }
      const { startTime } = await getTimeRangeForPeriodWithMode(
        period,
        owner.dailyResetTime,
        mode,
        timezone
      );
      windows.push({ period, start: clipStartByResetAt(startTime, reset), limit });
    }
    if (owner.limitTotalUsd && owner.limitTotalUsd > 0) {
      const start = scope === "provider" ? provider?.totalCostResetAt : resetAt;
      windows.push({ period: "total", start: start ?? null, limit: owner.limitTotalUsd });
    }
    if (!windows.length) continue;
    // Bind the authenticated key's own string: Postgres plans an unnamed statement for the
    // value, so it uses the key's index. A key read by subquery is unknown at planning and
    // averages over every key, which scanned the whole ledger.
    const ledgerOwner =
      scope === "key"
        ? eq(usageLedger.key, key.key)
        : eq(scope === "user" ? usageLedger.userId : usageLedger.finalProviderId, owner.id);
    const jobOwner =
      scope === "key"
        ? and(eq(videoJobs.userId, user.id), eq(videoJobs.keyId, key.id))
        : eq(scope === "user" ? videoJobs.userId : videoJobs.providerId, owner.id);
    const hit = await checkBudget(tx, windows, ledgerOwner, jobOwner, costUsd);
    if (hit) return hit;
  }
  return null;
}

/** Called with provider and user reservation locks held, only for a new job. */
export async function checkVideoQuota(
  tx: Transaction,
  actor: VideoActor,
  quote: VideoQuote,
  timezone?: string
): Promise<void> {
  if (await budgetHit(tx, actor, quote.costUsd, timezone)) {
    const { kind } = actor;
    throw new VideoError(
      429,
      `${JOB_WORDS[kind].service} spending limit exceeded`,
      `${kind}_quota_exceeded`
    );
  }
}

/** Only shared key/user budgets apply to ordinary traffic: the dedicated
 * provider is excluded from selection. Include completed tombstones so a lost
 * post-commit cache write cannot reopen the budget, even after log cleanup. */
export async function sharedVideoLimit(actor: SharedOwner): Promise<BudgetHit | null> {
  const { user, key } = actor;
  if (
    !user.dailyQuota &&
    !key.limitDailyUsd &&
    ![user, key].some(
      (owner) =>
        owner.limit5hUsd || owner.limitWeeklyUsd || owner.limitMonthlyUsd || owner.limitTotalUsd
    )
  )
    return null;
  const [commitment] = await db.execute(sql`
    SELECT 1 FROM ${videoJobs}
    WHERE ${eq(videoJobs.userId, user.id)} AND ${videoJobs.status} IN ('queued', 'in_progress', 'completed')
    LIMIT 1
  `);
  return commitment ? budgetHit(db, { user, key }, null) : null;
}

function resetFields(table: typeof keys | typeof users | typeof providers) {
  return {
    id: table.id,
    dailyResetMode: table.dailyResetMode,
    dailyResetTime: table.dailyResetTime,
    limit5hResetMode: table.limit5hResetMode,
  };
}

/** Only the transaction winning the terminal transition invokes this. The
 * message_request trigger projects one durable usage_ledger row; jobs persist
 * its request ID atomically. Redis is derived state, never the settlement fence. */
export async function settleVideo(tx: Transaction, job: typeof videoJobs.$inferSelect) {
  const [settings] = await tx
    .select({
      key: resetFields(keys),
      user: resetFields(users),
      provider: resetFields(providers),
      keyReset: keys.costResetAt,
      userReset: users.costResetAt,
      user5hReset: users.limit5hCostResetAt,
    })
    .from(keys)
    .innerJoin(users, eq(users.id, keys.userId))
    .innerJoin(providers, eq(providers.id, job.providerId))
    .where(and(eq(keys.id, job.keyId), eq(users.id, job.userId)));
  const unavailable = `${JOB_WORDS[job.kind].service} accounting unavailable`;
  if (!settings) throw new VideoError(503, unavailable);

  // Measure this hub's reservation through settlement, not clip length or the
  // provider's second-resolution clock. Keep billing anchored at settlement.
  const createdAt = new Date();
  const elapsedMs = createdAt.getTime() - job.createdAt.getTime();
  const [{ requestId }] = await tx
    .insert(messageRequest)
    .values({
      userId: job.userId,
      key: ledgerKey(job.keyId, job.userId),
      providerId: job.providerId,
      model: job.model,
      originalModel: job.model,
      endpoint: JOB_WORDS[job.kind].endpoint,
      apiType: "openai",
      statusCode: 200,
      // A late reconciliation must not overflow the integer column and block a charge.
      durationMs: Math.min(2_147_483_647, Math.max(0, elapsedMs)),
      costUsd: job.costUsd,
      costMultiplier: job.costMultiplier,
      groupCostMultiplier: job.groupCostMultiplier,
      createdAt,
    })
    .returning({ requestId: messageRequest.id });

  const [projected] = await tx
    .select({ id: usageLedger.id })
    .from(usageLedger)
    .where(and(eq(usageLedger.requestId, requestId), eq(usageLedger.costUsd, job.costUsd)));
  if (!projected) throw new VideoError(503, unavailable);

  // The job is still pending under the settlement lock. Add it exactly once
  // to the already-completed video component for each owner.
  const { key, user, provider } = settings;
  const anchors: Partial<Pick<typeof videoJobs.$inferInsert, `${Scope}5hUntil`>> = {};
  const fixed5h: Partial<Record<Scope, Fixed5hSnapshot>> = {};
  for (const scope of ["key", "user", "provider"] as const) {
    const owner = settings[scope];
    if (owner.limit5hResetMode !== "fixed") continue;
    const resetAt =
      scope === "key"
        ? resolveKeyCostResetAt(settings.keyReset, settings.userReset)
        : scope === "user"
          ? resolveUser5hCostResetAt(settings.userReset, settings.user5hReset)
          : null;
    const anchor = await fixedWindowEnd(tx, scope, owner.id, createdAt, resetAt);
    const until = anchor?.end ?? new Date(createdAt.getTime() + FIXED_WINDOW_MS);
    anchors[`${scope}5hUntil`] = until;
    fixed5h[scope] = {
      expiresAtMs: until.getTime(),
      usageUsd: new Decimal(anchor?.videoUsd ?? 0).plus(job.costUsd).toFixed(COST_SCALE),
    };
  }
  if (Object.keys(anchors).length) {
    await tx.update(videoJobs).set(anchors).where(eq(videoJobs.id, job.id));
  }
  const cost = Number(job.costUsd);
  const lease = (owner: typeof key) => ({
    id: owner.id,
    resetModes: { "5h": owner.limit5hResetMode, daily: owner.dailyResetMode },
  });
  return {
    requestId,
    async afterCommit() {
      const results = await Promise.allSettled([
        RateLimitService.trackCost(key.id, provider.id, job.id, cost, {
          requestId,
          createdAtMs: createdAt.getTime(),
          fixed5h,
          userId: user.id,
          key5hResetMode: key.limit5hResetMode,
          keyResetTime: key.dailyResetTime,
          keyResetMode: key.dailyResetMode,
          user5hResetMode: user.limit5hResetMode,
          userResetTime: user.dailyResetTime,
          userResetMode: user.dailyResetMode,
          provider5hResetMode: provider.limit5hResetMode,
          providerResetTime: provider.dailyResetTime,
          providerResetMode: provider.dailyResetMode,
        }),
        RateLimitService.settleLeaseBudgets({
          requestId,
          cost,
          fixed5h,
          entities: { key: lease(key), user: lease(user), provider: lease(provider) },
        }),
      ]);
      if (results.some((result) => result.status === "rejected")) {
        logger.warn("[Video] Rate-limit cache update failed", { requestId });
      }
    },
  };
}

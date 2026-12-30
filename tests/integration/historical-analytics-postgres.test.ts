import { drizzle, type PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres, { type Sql } from "postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveSystemTimezone } from "@/lib/utils/timezone";
import {
  findCustomRangeLeaderboard,
  findCustomRangeProviderCacheHitRateLeaderboard,
  findCustomRangeProviderLeaderboard,
  findCustomRangeUserCacheHitRateLeaderboard,
} from "@/repository/leaderboard";
import { getOverviewMetricsWithComparison } from "@/repository/overview";
import {
  getKeyStatisticsFromDB,
  getMixedStatisticsFromDB,
  getUserStatisticsFromDB,
} from "@/repository/statistics";
import { getSystemSettings } from "@/repository/system-config";

// Setup can preload these repositories through the Redis barrel. Rebind them to
// the connection owning the temp tables, never to the application's pool.
vi.hoisted(() => vi.resetModules());
vi.mock("@/drizzle/db", () => ({
  get db() {
    return database;
  },
}));
vi.mock("@/lib/utils/timezone", () => ({ resolveSystemTimezone: vi.fn() }));
vi.mock("@/repository/system-config", () => ({ getSystemSettings: vi.fn() }));

let database: PostgresJsDatabase;
const dsn = process.env.DSN ?? process.env.DATABASE_URL;

describe.skipIf(!dsn)("historical analytics on PostgreSQL", () => {
  let client: Sql;

  beforeAll(async () => {
    if (!dsn || !/test/i.test(new URL(dsn).pathname)) throw new Error("Test database required");
    client = postgres(dsn, { max: 1 });
    database = drizzle(client);
    // Use a session timezone different from every reporting timezone below.
    await client`SET TIME ZONE 'America/Los_Angeles'`;
    await client`CREATE TEMP TABLE users (
      id int PRIMARY KEY, name text NOT NULL, deleted_at timestamptz, tags jsonb, provider_group text
    )`;
    await client`CREATE TEMP TABLE keys (
      id int PRIMARY KEY, user_id int NOT NULL, name text NOT NULL, key varchar NOT NULL,
      deleted_at timestamptz
    )`;
    await client`CREATE TEMP TABLE providers (
      id int PRIMARY KEY, name text NOT NULL, deleted_at timestamptz, provider_type text NOT NULL
    )`;
    await client`CREATE TEMP TABLE usage_ledger (
      id serial PRIMARY KEY, user_id int NOT NULL, key varchar NOT NULL DEFAULT 'shared',
      created_at timestamptz NOT NULL, final_provider_id int NOT NULL DEFAULT 1,
      model varchar, original_model varchar, endpoint text, blocked_by text,
      is_replay boolean NOT NULL DEFAULT false, is_success boolean NOT NULL DEFAULT true,
      success_rate_outcome varchar, cost_usd numeric(21,15), duration_ms int,
      ttfb_ms int, first_byte_ms int, input_tokens bigint, output_tokens bigint,
      cache_creation_input_tokens bigint, cache_read_input_tokens bigint
    )`;
    await client`CREATE TEMP TABLE provider_cache_effectiveness (
      provider_id int, model text, window_end timestamptz,
      sample_count bigint, eligible_count bigint, theoretical_cache_tokens bigint,
      observed_cache_read_tokens bigint
    )`;
    await client`INSERT INTO users VALUES
      (1,'Alice',NULL,'["staff"]',NULL), (2,'Bob',NULL,'[]',E'qa，team\nops'),
      (3,'Deleted',now(),'["staff"]',NULL), (4,'Inactive',NULL,'[]',NULL)`;
    await client`INSERT INTO keys VALUES
      (1,1,'Main','shared',NULL), (2,1,'Inactive','unused',NULL),
      (3,1,'Revoked','revoked',now()), (4,2,'Private','shared',NULL)`;
    await client`INSERT INTO providers VALUES
      (1,'Compatible',NULL,'openai-compatible'), (2,'Other type',NULL,'claude'),
      (3,'Deleted',now(),'openai-compatible')`;
  });

  beforeEach(async () => {
    // PostgreSQL freezes CURRENT_TIMESTAMP at the transaction start.
    await client`BEGIN`;
    vi.mocked(resolveSystemTimezone).mockResolvedValue("Asia/Kathmandu");
    vi.mocked(getSystemSettings, { partial: true }).mockResolvedValue({
      billingModelSource: "redirected",
    });
  });

  afterEach(async () => {
    await client`ROLLBACK`;
  });

  afterAll(async () => {
    await client?.end();
  });

  it("keeps exact chart boundaries, zero series, aggregate privacy and ledger corrections", async () => {
    await client`
      WITH dates AS (
        SELECT date_trunc('day', now() AT TIME ZONE 'Asia/Kathmandu') AS local_day
      ), bounds AS (
        SELECT (local_day - interval '6 days') AT TIME ZONE 'Asia/Kathmandu' AS starts,
               (local_day + interval '1 day') AT TIME ZONE 'Asia/Kathmandu' AS ends
        FROM dates
      )
      INSERT INTO usage_ledger (user_id, key, created_at, cost_usd, endpoint, blocked_by, is_replay)
      SELECT user_id, key, at, cost, endpoint, blocked_by, replay FROM bounds, LATERAL (VALUES
        (1,'shared',starts,0.125000000000001,NULL,NULL,false),
        (1,'shared',starts - interval '1 microsecond',7,NULL,NULL,false),
        (1,'shared',ends,8,NULL,NULL,false),
        (1,'revoked',starts,100,NULL,NULL,false),
        (1,'unknown',starts,200,NULL,NULL,false),
        (2,'shared',starts,2,NULL,NULL,false),
        (3,'shared',starts,3,NULL,NULL,false),
        (2,'shared',starts,9,'/v1/RESPONSES/COMPACT/',NULL,false),
        (2,'shared',starts,9,NULL,'guard',false),
        (2,'shared',starts,9,NULL,NULL,true)
      ) AS v(user_id,key,at,cost,endpoint,blocked_by,replay)
    `;

    const mixed = await getMixedStatisticsFromDB(1, "7days");
    expect(mixed.ownKeys).toEqual(await getKeyStatisticsFromDB(1, "7days"));
    expect(mixed.ownKeys.filter((r) => r.api_calls > 0)).toEqual([
      {
        key_id: 1,
        key_name: "Main",
        date: mixed.othersAggregate[0].date,
        api_calls: 1,
        total_cost: "0.125000000000001",
      },
    ]);
    expect(mixed.ownKeys.filter((r) => r.key_id === 2).map((r) => r.api_calls)).toEqual(
      Array(7).fill(0)
    );
    expect(
      mixed.othersAggregate.map((r) => [r.user_name, r.api_calls, Number(r.total_cost)])
    ).toEqual([["__others__", 2, 5], ...Array(6).fill(["__others__", 0, 0])]);
    const admin = await getUserStatisticsFromDB("7days");
    expect(
      admin.filter((r) => r.api_calls > 0).map((r) => [r.user_id, r.api_calls, r.total_cost])
    ).toEqual([
      [1, 3, "300.125000000000001"],
      [2, 1, "2.000000000000000"],
    ]);
    expect(admin.filter((r) => r.user_id === 4).map((r) => r.api_calls)).toEqual(Array(7).fill(0));

    // Correct an old charge, and post a late billable request into the same local bucket.
    await client`UPDATE usage_ledger SET cost_usd = 0.25 WHERE cost_usd = 0.125000000000001`;
    await client`
      INSERT INTO usage_ledger (user_id, created_at, cost_usd)
      SELECT 1, created_at, 0 FROM usage_ledger WHERE cost_usd = 0.25
    `;
    expect(
      (await getMixedStatisticsFromDB(1, "7days")).ownKeys.find((r) => r.key_id === 1)
    ).toMatchObject({ api_calls: 2, total_cost: "0.250000000000000" });
  });

  it("preserves scoped overview averages and the three different date predicates", async () => {
    await client`
        WITH local AS (SELECT now() AT TIME ZONE 'Asia/Kathmandu' AS at), bounds AS (
          SELECT date_trunc('day', at) AT TIME ZONE 'Asia/Kathmandu' AS today_start,
                 (at + interval '1 day') AT TIME ZONE 'Asia/Kathmandu' AS future,
                 (at - interval '1 day') AT TIME ZONE 'Asia/Kathmandu' AS yesterday_end,
                 (date_trunc('day', at) + interval '1 day') AT TIME ZONE 'Asia/Kathmandu' AS tomorrow_start
          FROM local
        )
        INSERT INTO usage_ledger (user_id, created_at, cost_usd, duration_ms, is_success)
        SELECT v.* FROM bounds, LATERAL (VALUES
          (1, today_start, 0.125, 99, false),
          (1, today_start + interval '1 second', 0, NULL, true),
          (2, tomorrow_start - interval '1 second', 10, 1000, true),
          (1, tomorrow_start, 20, 2000, true),
          (1, future, 40, 3000, true),
          (1, yesterday_end, 80, 4000, true)
        ) AS v(user_id,created_at,cost_usd,duration_ms,is_success)
      `;
    const [rpm] = await client<{ n: number }[]>`
        SELECT count(*)::int AS n FROM usage_ledger WHERE user_id = 1 AND created_at >= now() - interval '1 minute'
      `;
    expect(await getOverviewMetricsWithComparison(1)).toEqual({
      todayRequests: 2,
      todayCost: 0.125,
      avgResponseTime: 99,
      todayErrorRate: 50,
      yesterdaySamePeriodRequests: 0,
      yesterdaySamePeriodCost: 0,
      yesterdaySamePeriodAvgResponseTime: 0,
      recentMinuteRequests: rpm.n,
    });
    expect(await getOverviewMetricsWithComparison()).toMatchObject({
      todayRequests: 3,
      todayCost: 10.125,
    });
  });

  it("matches total-only boards and preserves model and live entity filters across a DST day", async () => {
    vi.mocked(resolveSystemTimezone).mockResolvedValue("America/New_York");
    const range = { startDate: "2026-03-08", endDate: "2026-03-08" };
    const filters = { userTags: [" staff "], userGroups: ["team"] };
    await client`
      INSERT INTO usage_ledger
      (user_id, final_provider_id, created_at, cost_usd, model, original_model, success_rate_outcome,
       ttfb_ms, first_byte_ms, duration_ms, input_tokens, output_tokens, cache_creation_input_tokens,
       cache_read_input_tokens)
      VALUES
        (1,1,'2026-03-08T05:00Z',1,' redirect ',' original ','success',200,100,300,14,10,1,5),
        (1,1,'2026-03-09T03:59:59.999999Z',2,' ',NULL,NULL,300,NULL,500,10,NULL,0,10),
        (1,1,'2026-03-09T04:00Z',1000,'end',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL),
        (1,1,'2026-03-08T04:59:59.999999Z',1000,'early',NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL),
        (2,2,'2026-03-08T05:30Z',4,NULL,'fallback','failure',NULL,NULL,NULL,NULL,NULL,NULL,NULL),
        (3,3,'2026-03-08T05:30Z',8,'deleted',NULL,'success',NULL,NULL,NULL,NULL,NULL,NULL,NULL),
        (4,2,'2026-03-08T05:30Z',16,'excluded-by-user-filter',NULL,'success',NULL,NULL,NULL,NULL,NULL,NULL,NULL)
    `;
    const users = await findCustomRangeLeaderboard(range, filters, true);
    expect(users.map(({ modelStats: _modelStats, ...row }) => row)).toEqual(
      await findCustomRangeLeaderboard(range, filters)
    );
    expect(users.map((row) => row.userId)).toEqual([2, 1]);
    expect(users[1].modelStats).toEqual([
      { model: null, totalRequests: 1, totalCost: 2, totalTokens: 0 },
      { model: "redirect", totalRequests: 1, totalCost: 1, totalTokens: 30 },
    ]);

    const providers = await findCustomRangeProviderLeaderboard(range, "openai-compatible", true);
    expect(providers.map(({ modelStats: _modelStats, ...row }) => row)).toEqual(
      await findCustomRangeProviderLeaderboard(range, "openai-compatible")
    );
    expect(providers).toMatchObject([
      {
        providerId: 1,
        totalRequests: 2,
        totalCost: 3,
        successRate: 1,
        avgTtftMs: 250,
        avgTokensPerSecond: 50,
        modelStats: [{ model: "redirect", totalRequests: 1, successRate: 1 }],
      },
    ]);
    expect(await findCustomRangeUserCacheHitRateLeaderboard(range, filters, true)).toMatchObject([
      {
        userId: 1,
        cacheReadTokens: 15,
        cacheCreationCost: 1,
        cacheHitRate: 0.375,
        modelStats: [
          { model: null, cacheHitRate: 0.5 },
          { model: "redirect", cacheHitRate: 0.25 },
        ],
      },
    ]);
    vi.mocked(getSystemSettings, { partial: true }).mockResolvedValue({
      billingModelSource: "original",
    });
    expect(
      await findCustomRangeProviderCacheHitRateLeaderboard(range, "openai-compatible")
    ).toMatchObject([
      {
        providerId: 1,
        totalRequests: 2,
        cacheHitRate: 0.375,
        modelStats: [
          { model: "original", totalRequests: 1, cacheHitRate: 0.25, cacheCoefficientBp: null },
        ],
      },
    ]);
  });
});

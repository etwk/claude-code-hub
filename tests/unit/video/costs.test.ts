import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { access } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import Redis from "ioredis";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProxyRateLimitGuard } from "@/app/v1/_lib/proxy/rate-limit-guard";
import type { ProxySession } from "@/app/v1/_lib/proxy/session";
import {
  checkVideoQuota,
  quoteMusic,
  quoteVideo,
  sharedVideoLimit,
} from "@/app/v1/_lib/video/costs";
import type { VideoActor, VideoQuote } from "@/app/v1/_lib/video/types";
import { RateLimitService } from "@/lib/rate-limit";
import { buildLeaseKey } from "@/lib/rate-limit/lease";
import { LeaseService } from "@/lib/rate-limit/lease-service";
import { RateLimitService as RedisRateLimits } from "@/lib/rate-limit/service";
import {
  clearSingleKeyCostCache,
  clearUser5hCostCache,
  clearUserCostCache,
  prepareUserStatisticsResetFixed5h,
} from "@/lib/redis/cost-cache-cleanup";
import { collectModelPriceFieldEntries } from "@/lib/utils/model-price-fields";
import { findLatestPriceByModel } from "@/repository/model-price";
import { getGroupCostMultiplier } from "@/repository/provider-groups";
import type { ModelPrice, ModelPriceData } from "@/types/model-price";

const redisClient = vi.hoisted(() => vi.fn());
vi.mock("@/lib/redis", () => ({ getRedisClient: redisClient }));
vi.mock("@/lib/config/system-settings-cache", () => ({
  getCachedSystemSettings: async () => ({}),
}));
const reader = vi.hoisted(() => ({ execute: vi.fn() }));
vi.mock("@/drizzle/db", () => ({ db: reader }));
vi.mock("@/lib/session-manager", () => ({ SessionManager: {} }));
vi.mock("@/lib/utils/timezone", () => ({ resolveSystemTimezone: async () => "UTC" }));
vi.mock("@/repository/model-price", () => ({ findLatestPriceByModel: vi.fn() }));
vi.mock("@/repository/provider-groups", () => ({ getGroupCostMultiplier: vi.fn() }));
vi.mock("@/lib/rate-limit", () => ({
  RateLimitService: {
    get5hWindowResetAt: vi.fn(),
    getFixed5hOrdinaryCost: vi.fn(),
    restoreFixed5hCost: vi.fn(),
    checkTotalCostLimit: vi.fn(async () => ({ allowed: true })),
    checkKeyUserCostLimitsWithLease: vi.fn(async () => ({ allowed: true })),
    checkAndTrackKeyUserSession: vi.fn(async () => ({ allowed: true })),
    trackCost: vi.fn(),
    settleLeaseBudgets: vi.fn(),
  },
}));
vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const now = new Date("2026-03-19T12:00:00Z");
const resets = { dailyResetTime: "00:00", dailyResetMode: "fixed", limit5hResetMode: "rolling" };
const quote: VideoQuote = { seconds: 4, size: "640x360", tier: "small", costUsd: "1" };
type Transaction = Parameters<typeof checkVideoQuota>[0];
let actor: VideoActor;

beforeEach(() => {
  vi.clearAllMocks();
  actor = {
    kind: "video",
    key: { id: 2, key: "first", providerGroup: "green,blue", ...resets },
    user: { id: 3, providerGroup: "orange", ...resets },
    provider: { id: 5, costMultiplier: 1, groupTag: "blue,green,orange", ...resets },
    model: "video-example",
  } as VideoActor;
  vi.mocked(getGroupCostMultiplier).mockResolvedValue(1);
});

function price(priceData: ModelPriceData, source: ModelPrice["source"] = "manual") {
  vi.mocked(findLatestPriceByModel).mockResolvedValue({
    id: 7,
    modelName: actor.model,
    priceData,
    source,
    createdAt: now,
    updatedAt: now,
  });
}

describe("music price per delivered second", () => {
  beforeEach(() => {
    actor = { ...actor, kind: "music", model: "music-example" };
  });

  it("holds a song's cap at one rate per second, with both multipliers", async () => {
    actor.provider.costMultiplier = 1.25;
    vi.mocked(getGroupCostMultiplier).mockResolvedValue(1.5);
    price({ music_cost_per_second: 0.002, video_cost_per_second: { music: 9 } });
    expect(await quoteMusic(actor, 360, "flac")).toEqual({
      seconds: 360,
      size: "flac",
      tier: "music",
      costUsd: "1.350000000000000",
      costMultiplier: 1.25,
      groupCostMultiplier: 1.5,
    });
    expect(collectModelPriceFieldEntries({ music_cost_per_second: 0.002 })).toContainEqual(
      expect.objectContaining({ path: "music_cost_per_second", kind: "supported" })
    );
  });

  it.each([
    ["no music rate, only a video tier", { video_cost_per_second: { music: 1 } }],
    ["a zero rate", { music_cost_per_second: 0 }],
    ["a tiered rate", { music_cost_per_second: { flac: 1 } }],
  ])("refuses a song priced by %s", async (_name, data) => {
    price(data as ModelPriceData);
    await expect(quoteMusic(actor, 30, "mp3")).rejects.toMatchObject({
      status: 503,
      code: "music_price_unavailable",
      message: "Music pricing unavailable",
    });
  });
});

describe("video price per generated second", () => {
  it("uses the requested tier, duration and both multipliers without fixed request charges", async () => {
    actor.provider.costMultiplier = 1.25;
    vi.mocked(getGroupCostMultiplier).mockResolvedValue(1.5);
    price({
      mode: "video_generation",
      video_cost_per_second: { small: 0.123, large: 2 },
      input_cost_per_request: 10,
    });
    const result = await quoteVideo(actor, 7, "640x360", "small");
    expect(result).toEqual({
      seconds: 7,
      size: "640x360",
      tier: "small",
      costUsd: "1.614375000000000",
      costMultiplier: 1.25,
      groupCostMultiplier: 1.5,
    });
    expect(getGroupCostMultiplier).toHaveBeenCalledWith("green,blue");
  });

  it("uses official provider pricing and marks its tier as a supported field", async () => {
    const pricing = { regional: { video_cost_per_second: { wide: 0.2 } } };
    price(
      { pricing, official_pricing_provider: "regional", video_cost_per_second: { wide: 4 } },
      "cloud"
    );
    const result = await quoteVideo(actor, 3, "960x540", "wide");
    expect(result.costUsd).toBe("0.600000000000000");
    expect(collectModelPriceFieldEntries({ pricing })).toContainEqual(
      expect.objectContaining({
        path: "pricing.regional.video_cost_per_second.wide",
        kind: "supported",
      })
    );
  });

  it("does not inherit another provider's tier or substitute an image/request price", async () => {
    price(
      {
        video_cost_per_second: { small: 1 },
        official_pricing_provider: "regional",
        pricing: { regional: { input_cost_per_request: 1, output_cost_per_image: 0.2 } },
      },
      "cloud"
    );
    await expect(quoteVideo(actor, 4, quote.size, quote.tier)).rejects.toMatchObject({
      status: 503,
    });
  });

  it.each([undefined, null, "1", -1, 0, Number.NaN, Number.POSITIVE_INFINITY, 1e-20, 1e6])(
    "fails closed on a missing, invalid or unrepresentable price: %s",
    async (rate) => {
      price({ video_cost_per_second: { small: rate as number, other: 1 } });
      await expect(quoteVideo(actor, 4, quote.size, quote.tier)).rejects.toMatchObject({
        status: 503,
        code: "video_price_unavailable",
      });
    }
  );
});

// Use only the local test image, a private socket and no network or persistent data.
const dockerHost = ["--host", "unix:///var/run/docker.sock"];
const redisImage = "redis:7-alpine";
const hasRedis =
  process.platform === "linux" &&
  spawnSync("docker", [...dockerHost, "image", "inspect", redisImage], {
    stdio: "ignore",
    timeout: 3000,
  }).status === 0;

it.skipIf(!hasRedis)(
  "restores the original fixed expiry and cumulative spend, ignoring late callbacks",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "video-fixed-"));
    const docker = (...args: string[]) =>
      execFileSync("docker", [...dockerHost, ...args], { timeout: 10000, encoding: "utf8" }).trim();
    let container: string | undefined;
    let redis: Redis | undefined;
    try {
      container = docker(
        "run",
        "--pull=never",
        "--rm",
        "-d",
        "--network=none",
        "--user",
        `${process.getuid?.()}:${process.getgid?.()}`,
        "-v",
        `${dir}:/socket`,
        redisImage,
        "redis-server",
        "--port",
        "0",
        "--unixsocket",
        "/socket/test.sock",
        "--save",
        "",
        "--appendonly",
        "no"
      );
      const path = join(dir, "test.sock");
      await vi.waitFor(() => access(path), { timeout: 5000 });
      redis = new Redis({ path, retryStrategy: () => null });
      await redis.ping();
      redisClient.mockReturnValue(redis);
      const expiresAtMs = Date.now() + 60_000;
      const settle = (usageUsd: string, expiry = expiresAtMs) => {
        const snapshot = { expiresAtMs: expiry, usageUsd };
        return RedisRateLimits.trackCost(2, 5, "video", 1, {
          userId: 3,
          key5hResetMode: "fixed",
          user5hResetMode: "fixed",
          provider5hResetMode: "fixed",
          fixed5h: { key: snapshot, user: snapshot, provider: snapshot },
        });
      };
      // The first charge never reached Redis. The second snapshot includes both.
      await settle("3.5");
      await settle("2.5");
      await settle("100", Date.now() - 1);
      for (const [scope, id] of [
        ["key", 2],
        ["user", 3],
        ["provider", 5],
      ] as const) {
        expect(await RedisRateLimits.getCurrentCost(id, scope, "5h", "00:00", "fixed")).toBe(3.5);
        expect(await redis.pexpiretime(`${scope}:${id}:cost_5h_fixed`)).toBe(expiresAtMs);
      }
      const key = "key:2:cost_5h_fixed";
      vi.stubEnv("VIDEO_PROVIDER_ID", "5");
      vi.stubEnv("VIDEO_MODEL_ID", "video-example");
      const createdAtMs = Date.now() - 200;
      const ordinaryExpiry = createdAtMs + 5 * 60 * 60 * 1000;
      await RedisRateLimits.trackCost(6, 5, "ordinary", 1.25, {
        createdAtMs,
        key5hResetMode: "fixed",
      });
      expect(await RedisRateLimits.getFixed5hOrdinaryCost(6, "key")).toEqual({
        end: new Date(ordinaryExpiry),
        ordinaryUsd: "1.25",
      });
      expect(await RedisRateLimits.get5hWindowResetAt(6, "key", "fixed")).toEqual(
        new Date(ordinaryExpiry)
      );
      await redis.del("key:6:cost_5h_fixed");
      expect(await RedisRateLimits.get5hWindowResetAt(6, "key", "fixed")).toBeNull();
      // A legacy counter contains ordinary spend. Adding a video and a delayed
      // ordinary increment, in either order, must count each exactly once.
      for (const videoFirst of [true, false]) {
        await redis.set(key, "1.25", "PXAT", expiresAtMs);
        const video = () =>
          RedisRateLimits.restoreFixed5hCost("key", 2, { expiresAtMs, usageUsd: "3.5" });
        if (videoFirst) await video();
        await RedisRateLimits.trackCost(2, 5, "ordinary", 1, { key5hResetMode: "fixed" });
        await video();
        await settle("4.5");
        expect(await RedisRateLimits.getCurrentCost(2, "key", "5h", "00:00", "fixed")).toBe(6.75);
        expect(await RedisRateLimits.getFixed5hOrdinaryCost(2, "key")).toEqual({
          end: new Date(expiresAtMs),
          ordinaryUsd: "2.25",
        });
        expect(await redis.pexpiretime(key)).toBe(expiresAtMs);
        const lease = await LeaseService.refreshCostLeaseFromDb({
          entityId: 2,
          entityType: "key",
          window: "5h",
          resetMode: "fixed",
          limitAmount: 10,
        });
        expect(lease?.currentUsage).toBe(6.75);
      }

      // The first window was committed in SQL but its callback was delayed
      // across an administrative reset. Neither restore path may reopen it.
      const fixedResetAt = new Date();
      const cleanup = await clearUser5hCostCache({ userId: 3, resetMode: "fixed", fixedResetAt });
      expect(cleanup).toMatchObject({ costKeysDeleted: 1, leaseKeysDeleted: 1 });
      const userKey = "user:3:cost_5h_fixed";
      await settle("7.5");
      await RedisRateLimits.restoreFixed5hCost("user", 3, { expiresAtMs, usageUsd: "7.5" });
      expect(await redis.get(userKey)).toBeNull();
      expect(await RedisRateLimits.getCurrentCost(2, "key", "5h", "00:00", "fixed")).toBe(9.75);
      const nextExpiry = fixedResetAt.getTime() + 5 * 60 * 60 * 1000 + 1;
      await RedisRateLimits.restoreFixed5hCost("user", 3, {
        expiresAtMs: nextExpiry,
        usageUsd: "0.5",
      });
      await settle("8");
      expect(await RedisRateLimits.getCurrentCost(3, "user", "5h", "00:00", "fixed")).toBe(0.5);
      expect(await redis.pexpiretime(userKey)).toBe(nextExpiry);
      const userLease = buildLeaseKey("user", 3, "5h", "fixed");
      const keyLease = buildLeaseKey("key", 2, "5h", "fixed");
      for (const lease of [userLease, keyLease]) {
        await redis.set(lease, JSON.stringify({ remainingBudget: 10 }), "EX", 60);
      }
      const delayed = {
        requestId: "pre-reset",
        cost: 1,
        fixed5h: { key: { expiresAtMs }, user: { expiresAtMs } },
        entities: {
          key: { id: 2, resetModes: { "5h": "fixed" } },
          user: { id: 3, resetModes: { "5h": "fixed" } },
          provider: { id: 5 },
        },
      } as const;
      const first = await RedisRateLimits.settleLeaseBudgets(delayed);
      expect(first.status).toBe("settled");
      expect(await RedisRateLimits.settleLeaseBudgets(delayed)).toEqual({
        ...first,
        status: "duplicate",
      });
      expect(JSON.parse((await redis.get(userLease)) ?? "{}").remainingBudget).toBe(10);
      expect(JSON.parse((await redis.get(keyLease)) ?? "{}").remainingBudget).toBe(9);

      const reset = { resetId: "full", userId: 3, keyIds: [2] };
      const cutoff = await prepareUserStatisticsResetFixed5h(reset);
      expect(cutoff).toBeTruthy();
      await settle("10");
      expect(await redis.mget(key, userKey, keyLease, userLease)).toEqual([null, null, null, null]);
      expect(await RedisRateLimits.getCurrentCost(5, "provider", "5h", "00:00", "fixed")).toBe(10);
      await redis.set(key, "1.25", "EX", 60);
      expect(await prepareUserStatisticsResetFixed5h(reset)).toBe(cutoff);
      expect(await redis.get(key)).toBe("1.25");

      // Limits-only resets must fence even when a delayed callback would be
      // the first writer. A key reset must not affect its parent or siblings.
      const limitsAt = new Date(Date.now() - 3000);
      const stale = { expiresAtMs, usageUsd: "9" };
      await clearSingleKeyCostCache({ keyId: 7, keyHash: "test", fixedResetAt: limitsAt });
      await RedisRateLimits.restoreFixed5hCost("key", 7, stale);
      await RedisRateLimits.restoreFixed5hCost("key", 8, stale);
      await RedisRateLimits.restoreFixed5hCost("user", 9, stale);
      expect(
        await redis.mget("key:7:cost_5h_fixed", "key:8:cost_5h_fixed", "user:9:cost_5h_fixed")
      ).toEqual([null, "0|9", "0|9"]);
      await clearUserCostCache({
        userId: 9,
        keyIds: [7, 8, 10],
        keyHashes: [],
        fixedResetAt: limitsAt,
      });
      await RedisRateLimits.restoreFixed5hCost("user", 9, stale);
      await RedisRateLimits.restoreFixed5hCost("key", 8, stale);
      await RedisRateLimits.restoreFixed5hCost("key", 10, stale);
      expect(
        await redis.mget("key:10:cost_5h_fixed", "key:8:cost_5h_fixed", "user:9:cost_5h_fixed")
      ).toEqual([null, null, null]);
      expect(await redis.get(key)).toBe("1.25");

      const keys = ["key:8:cost_5h_fixed", "user:9:cost_5h_fixed"];
      const leases = [
        buildLeaseKey("key", 8, "5h", "fixed"),
        buildLeaseKey("user", 9, "5h", "fixed"),
      ];
      for (const lease of leases) {
        await redis.set(lease, JSON.stringify({ remainingBudget: 10 }), "EX", 60);
      }
      const charge = async (delta: number, cost: number) => {
        const createdAtMs = limitsAt.getTime() + delta;
        await RedisRateLimits.trackCost(8, 5, "ordinary", cost, {
          userId: 9,
          key5hResetMode: "fixed",
          user5hResetMode: "fixed",
          createdAtMs,
        });
        await RedisRateLimits.settleLeaseBudgets({
          requestId: `ordinary-${delta}`,
          cost,
          createdAtMs,
          entities: {
            key: { id: 8, resetModes: { "5h": "fixed" } },
            user: { id: 9, resetModes: { "5h": "fixed" } },
            provider: { id: 5 },
          },
        });
      };
      await charge(-200, 8);
      await charge(0, 7);
      expect(await redis.mget(...keys)).toEqual([null, null]);
      await charge(1, 1.25);
      await charge(-1, 9);
      await charge(200, 0.75);
      expect(await redis.mget(...keys)).toEqual(["2", "2"]);
      for (const key of keys) {
        expect(await redis.pexpiretime(key)).toBe(limitsAt.getTime() + 1 + 5 * 60 * 60 * 1000);
      }
      for (const lease of leases) {
        expect(JSON.parse((await redis.get(lease)) ?? "{}").remainingBudget).toBe(8);
      }
    } finally {
      redisClient.mockReset();
      vi.unstubAllEnvs();
      redis?.disconnect();
      if (container) docker("rm", "-f", container);
      rmSync(dir, { recursive: true, force: true });
    }
  },
  20_000
);

// Run the actual Drizzle aggregate and billing predicates against an isolated
// relational fixture; no service, credentials, or persistent database required.
describe("video reservation budgets", () => {
  let db: DatabaseSync;
  const dialect = new PgDialect();
  const tx = {
    execute(query: SQL) {
      const { sql, params } = dialect.sqlToQuery(query);
      return db.prepare(sql.replace(/\$\d+/g, "?")).all(...(params as (string | number)[]));
    },
  } as unknown as Transaction;
  const admit = (costUsd = "1") => checkVideoQuota(tx, actor, { ...quote, costUsd }, "UTC");

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(now);
    db = new DatabaseSync(":memory:");
    reader.execute.mockImplementation(tx.execute);
    vi.mocked(RateLimitService.getFixed5hOrdinaryCost).mockResolvedValue(null);
    db.function("regexp_replace", (value, pattern, replacement) =>
      String(value).replace(new RegExp(String(pattern)), String(replacement))
    );
    db.exec(`
      CREATE TABLE keys(id, user_id, key);
      INSERT INTO keys VALUES (2, 3, 'first');
      CREATE TABLE video_jobs(key_id, user_id, provider_id, status, cost_usd, created_at);
      INSERT INTO video_jobs VALUES
        (2, 3, 5, 'queued', 1, '2024-01-01'),
        (2, 3, 5, 'in_progress', 2, '2026-03-19'),
        (2, 3, 5, 'completed', 10, '2026-03-19'),
        (2, 3, 5, 'failed', 10, '2026-03-19'),
        (4, 3, 5, 'queued', 4, '2026-03-19'),
        (8, 6, 5, 'queued', 8, '2026-03-19'),
        (8, 6, 7, 'in_progress', 16, '2026-03-19');
      ALTER TABLE video_jobs ADD COLUMN key_5h_until;
      ALTER TABLE video_jobs ADD COLUMN user_5h_until;
      ALTER TABLE video_jobs ADD COLUMN provider_5h_until;
      CREATE TABLE usage_ledger(key, user_id, final_provider_id, cost_usd, created_at, blocked_by, is_replay, endpoint);
      INSERT INTO usage_ledger VALUES
        ('first', 3, 5, 2, '2026-03-19T11:00:00.000Z', NULL, false, '/v1/videos'),
        ('first', 3, 5, 4, '2026-03-02', NULL, false, '/v1/messages'),
        ('first', 3, 5, 8, '2023-02-01', NULL, false, '/v1/messages'),
        ('first', 3, 5, 32, '2026-03-19', NULL, true, '/v1/messages'),
        ('first', 3, 5, 32, '2026-03-19', 'blocked', false, '/v1/messages'),
        ('first', 3, 5, 32, '2026-03-19', NULL, false, '/v1/messages/count_tokens/'),
        ('other', 7, 9, 64, '2026-03-19', NULL, false, '/v1/videos');
      CREATE VIEW usage_cost_hourly AS
        WITH scopes(scope) AS (VALUES ('key'), ('user'), ('provider'))
        SELECT scope, CAST(CASE scope WHEN 'key' THEN key WHEN 'user' THEN user_id
          ELSE final_provider_id END AS text) AS owner,
          strftime('%Y-%m-%dT%H:00:00.000Z', created_at) AS bucket,
          endpoint IN ('/v1/videos', '/v1/music') AS is_job, SUM(cost_usd) AS cost_usd
        FROM usage_ledger CROSS JOIN scopes
        WHERE blocked_by IS NULL AND NOT is_replay AND (endpoint IS NULL OR
          lower(rtrim(endpoint, '/')) NOT IN ('/v1/messages/count_tokens', '/v1/responses/compact'))
        GROUP BY scope, owner, bucket, is_job;
    `);
  });

  afterEach(() => {
    db.close();
    vi.unstubAllEnvs();
    vi.useRealTimers();
  });

  it.each([
    ["key", 3],
    ["user", 7],
    ["provider", 15],
  ] as const)(
    "counts only the %s's live holds across monthly and all-time budgets",
    async (scope, held) => {
      const owner = actor[scope];
      owner.limitMonthlyUsd = held + 6 + 1;
      owner.limitTotalUsd = held + 14 + 2;
      await expect(admit()).resolves.toBeUndefined();
      await expect(admit("1.000000000000001")).rejects.toMatchObject({ status: 429 });
      owner.limitMonthlyUsd += 10;
      await expect(admit("2")).resolves.toBeUndefined();
      await expect(admit("2.01")).rejects.toMatchObject({ status: 429 });
    }
  );

  it("sends the key's own string to its ledger sum, so Postgres plans for that key", async () => {
    // A partial reset hour still needs the raw index with the authenticated key bound.
    actor.key.limitTotalUsd = 100;
    actor.key.costResetAt = new Date("2026-03-19T10:15:00Z");
    const execute = vi.spyOn(tx, "execute");
    await expect(admit()).resolves.toBeUndefined();
    const ledger = execute.mock.calls
      .map(([query]) => dialect.sqlToQuery(query as SQL))
      .filter((query) => query.sql.includes('"usage_ledger"'));
    execute.mockRestore();
    expect(ledger).toHaveLength(1);
    expect(ledger[0].params).toContain("first");
    expect(ledger[0].sql).not.toContain('"keys"');
  });

  it("applies the later key/user reset to ledger spend but never to outstanding holds", async () => {
    actor.key.limitTotalUsd = 4;
    actor.user.costResetAt = new Date("2026-03-19T11:30:00Z");
    actor.key.costResetAt = new Date("2026-03-01T00:00:00Z");
    await expect(admit()).resolves.toBeUndefined();
    await expect(admit("1.01")).rejects.toMatchObject({ status: 429 });
    actor.user.costResetAt = null;
    await expect(admit()).rejects.toMatchObject({ status: 429 });
  });

  it("keeps provider total resets separate from recurring periods", async () => {
    actor.provider.totalCostResetAt = new Date("2026-03-19T11:30:00Z");
    actor.provider.limitTotalUsd = 16;
    await expect(admit()).resolves.toBeUndefined();
    actor.provider.limitWeeklyUsd = 16;
    await expect(admit()).rejects.toMatchObject({ status: 429 });
  });

  it("counts holds but not spend from an expired fixed window with no anchor", async () => {
    actor.key.limit5hUsd = 4;
    actor.key.limit5hResetMode = "fixed";
    await expect(admit()).resolves.toBeUndefined();
    await expect(admit("1.01")).rejects.toMatchObject({ status: 429 });
  });

  it("honors a committed fixed window when the Redis update was lost", async () => {
    actor.key.limit5hUsd = 5;
    actor.key.limit5hResetMode = "fixed";
    db.exec(
      `UPDATE video_jobs SET key_5h_until = '2026-03-19T16:00:00.000Z', cost_usd = 2 WHERE status = 'completed'`
    );
    await expect(admit()).rejects.toMatchObject({ status: 429 });
    await expect(sharedVideoLimit(actor)).resolves.toMatchObject({ period: "5h", current: 5 });
    expect(RateLimitService.restoreFixed5hCost).toHaveBeenCalledWith("key", 2, {
      expiresAtMs: Date.parse("2026-03-19T16:00:00Z"),
      usageUsd: "2",
    });
    vi.setSystemTime(new Date("2026-03-19T16:00:00Z"));
    await expect(sharedVideoLimit(actor)).resolves.toBeNull();
  });

  it("excludes a charge just before the exact window but includes it when it opened the Redis window", async () => {
    actor.key.limit5hResetMode = "fixed";
    actor.key.limit5hUsd = 6;
    db.exec(`
      INSERT INTO usage_ledger VALUES ('first', 3, 5, 6, '2026-03-19T10:59:59.600Z', NULL, false, '/v1/messages');
      UPDATE video_jobs SET key_5h_until = '2026-03-19T16:00:00.000Z', cost_usd = 2 WHERE status = 'completed';
    `);
    // The durable window holds 3 reserved + 2 settled; another 1 fits.
    await expect(sharedVideoLimit(actor)).resolves.toBeNull();
    await expect(admit()).resolves.toBeUndefined();
    await expect(admit("1.01")).rejects.toMatchObject({ status: 429 });
    db.exec("UPDATE video_jobs SET key_5h_until = NULL");
    vi.mocked(RateLimitService.getFixed5hOrdinaryCost).mockResolvedValue({
      end: new Date("2026-03-19T16:00:00Z"),
      ordinaryUsd: "0",
    });
    await expect(sharedVideoLimit(actor)).resolves.toBeNull();
    vi.mocked(RateLimitService.getFixed5hOrdinaryCost).mockResolvedValue({
      end: new Date("2026-03-19T15:59:59.600Z"),
      ordinaryUsd: "6",
    });
    await expect(sharedVideoLimit(actor)).resolves.toMatchObject({ period: "5h", current: 11 });
  });

  it("uses the larger ordinary subtotal and counts videos and outstanding holds once", async () => {
    actor.key.limit5hResetMode = "fixed";
    actor.key.limit5hUsd = 10;
    const end = new Date("2026-03-19T16:00:00Z");
    db.exec(`
      UPDATE video_jobs SET key_5h_until = '${end.toISOString()}', cost_usd = 2 WHERE status = 'completed';
      INSERT INTO usage_ledger VALUES ('first', 3, 5, 4, '2026-03-19T10:59:59.800Z', NULL, false, '/v1/messages');
    `);
    vi.mocked(RateLimitService.getFixed5hOrdinaryCost).mockResolvedValue({ end, ordinaryUsd: "4" });
    // 4 ordinary + 2 video + 3 held = 9, so exactly one fits.
    await expect(admit()).resolves.toBeUndefined();
    await expect(admit("1.01")).rejects.toMatchObject({ status: 429 });
    db.exec(
      `UPDATE usage_ledger SET created_at='2026-03-19T11:00:00.001Z' WHERE created_at='2026-03-19T10:59:59.800Z'`
    );
    await expect(admit()).resolves.toBeUndefined();
    db.exec(
      `INSERT INTO usage_ledger VALUES ('first', 3, 5, 1, '2026-03-19T11:10:00.000Z', NULL, false, '/v1/messages')`
    );
    await expect(sharedVideoLimit(actor)).resolves.toMatchObject({ period: "5h", current: 10 });
  });

  it("a user-only fixed reset retires the old user anchor but not holds or other limits", async () => {
    actor.user.limit5hResetMode = "fixed";
    actor.user.limit5hUsd = 8;
    db.exec(`UPDATE video_jobs SET user_5h_until = '2026-03-19T16:00:00.000Z',
      key_5h_until = '2026-03-19T16:00:00.000Z', cost_usd = 2 WHERE status = 'completed'`);
    await expect(admit()).rejects.toMatchObject({ status: 429 });
    actor.user.limit5hCostResetAt = new Date("2026-03-19T11:30:00Z");
    await expect(sharedVideoLimit(actor)).resolves.toBeNull();
    expect(RateLimitService.restoreFixed5hCost).not.toHaveBeenCalled();
    await expect(admit()).resolves.toBeUndefined();
    await expect(admit("1.01")).rejects.toMatchObject({ status: 429 });
    actor.user.dailyQuota = 8;
    await expect(sharedVideoLimit(actor)).resolves.toMatchObject({ period: "daily", current: 9 });
    actor.key.limit5hResetMode = "fixed";
    actor.key.limit5hUsd = 5;
    await expect(sharedVideoLimit(actor)).resolves.toMatchObject({ period: "5h", current: 5 });
  });

  it("never preloads a committed ordinary charge while its Redis increment is pending", async () => {
    actor.key.limit5hUsd = 6;
    actor.key.limit5hResetMode = "fixed";
    db.exec(`
      UPDATE video_jobs SET key_5h_until = '2026-03-19T16:00:00.000Z', cost_usd = 2 WHERE status = 'completed';
      INSERT INTO usage_ledger VALUES ('first', 3, 5, 1, '2026-03-19T11:30:00.000Z', NULL, false, '/v1/messages');
    `);
    await expect(sharedVideoLimit(actor)).resolves.toMatchObject({ period: "5h", current: 6 });
    expect(RateLimitService.restoreFixed5hCost).toHaveBeenCalledWith("key", 2, {
      expiresAtMs: Date.parse("2026-03-19T16:00:00Z"),
      usageUsd: "2",
    });
  });

  it("guards ordinary user and key budgets only when video is enabled", async () => {
    const session = { authState: actor, sessionId: "test" } as unknown as ProxySession;
    actor.key.limitMonthlyUsd = 9;
    actor.user.limitTotalUsd = 21;
    vi.stubEnv("VIDEO_PROVIDER_ID", "5");
    vi.stubEnv("VIDEO_MODEL_ID", "");
    await ProxyRateLimitGuard.ensure(session);
    expect(reader.execute).not.toHaveBeenCalled();
    vi.stubEnv("VIDEO_MODEL_ID", actor.model);
    await expect(ProxyRateLimitGuard.ensure(session)).rejects.toMatchObject({
      limitType: "usd_monthly",
      currentUsage: 9,
    });
    expect(RateLimitService.checkKeyUserCostLimitsWithLease).toHaveBeenCalledTimes(1);
    actor.key.limitMonthlyUsd = 10;
    await expect(ProxyRateLimitGuard.ensure(session)).rejects.toMatchObject({
      limitType: "usd_total",
      currentUsage: 21,
    });
  });

  it("uses the ledger once after settlement even with cold or stale Redis counters", async () => {
    actor.key.limitTotalUsd = 17;
    await expect(sharedVideoLimit(actor)).resolves.toMatchObject({ current: 17, period: "total" });
    db.exec(`
      UPDATE video_jobs SET status = 'completed' WHERE key_id = 2 AND status IN ('queued', 'in_progress');
      INSERT INTO usage_ledger VALUES ('first', 3, 5, 3, '2026-03-19T12:00:00.000Z', NULL, false, '/v1/videos');
    `);
    await expect(sharedVideoLimit(actor)).resolves.toMatchObject({ current: 17, period: "total" });
    actor.key.limitTotalUsd = 18;
    await expect(sharedVideoLimit(actor)).resolves.toBeNull();
  });

  it("respects a fixed five-hour window anchored after earlier spend", async () => {
    actor.key.limit5hUsd = 4;
    actor.key.limit5hResetMode = "fixed";
    vi.mocked(RateLimitService.getFixed5hOrdinaryCost).mockResolvedValue({
      end: new Date("2026-03-19T16:30:00Z"),
      ordinaryUsd: "0",
    });
    await expect(admit()).resolves.toBeUndefined();
    await expect(admit("1.01")).rejects.toMatchObject({ status: 429 });
    actor.key.limit5hResetMode = "rolling";
    await expect(admit()).rejects.toMatchObject({ status: 429 });
  });

  it("does not apply the rolling five-hour reset to the user's daily quota", async () => {
    actor.user.limit5hUsd = 8;
    await expect(admit()).rejects.toMatchObject({ status: 429 });
    actor.user.limit5hCostResetAt = new Date("2026-03-19T11:30:00Z");
    await expect(admit()).resolves.toBeUndefined();
    actor.user.dailyQuota = 8;
    await expect(admit()).rejects.toMatchObject({ status: 429 });
    actor.user.dailyResetTime = "11:30";
    await expect(admit()).resolves.toBeUndefined();
    actor.user.dailyResetMode = "rolling";
    await expect(admit()).rejects.toMatchObject({ status: 429 });
  });
});

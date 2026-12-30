// @vitest-environment node
import { execFileSync, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { Hono } from "hono";
import postgres from "postgres";
import { afterAll, beforeAll, beforeEach, describe, expect, test, vi } from "vitest";
import type * as Jobs from "@/app/v1/_lib/video/jobs";
import type { VideoActor, VideoQuote, VideoUpdate } from "@/app/v1/_lib/video/types";

// Keep the shared test hooks away from configured services, even when this file is skipped.
const { trackCost, settleLeaseBudgets, getFixed5hOrdinaryCost } = vi.hoisted(() => {
  vi.stubEnv("DSN", "");
  vi.stubEnv("DATABASE_URL", "");
  vi.stubEnv("REDIS_URL", "");
  return {
    trackCost: vi.fn(),
    settleLeaseBudgets: vi.fn(),
    getFixed5hOrdinaryCost: vi
      .fn<() => Promise<{ end: Date; ordinaryUsd: string } | null>>()
      .mockResolvedValue(null),
  };
});
vi.mock("@/lib/rate-limit", () => ({
  RateLimitService: { trackCost, settleLeaseBudgets, getFixed5hOrdinaryCost },
}));
vi.mock("@/lib/utils/timezone", () => ({ resolveSystemTimezone: vi.fn(async () => "UTC") }));

// Linux + an already-local image only. No pulls, configured DSN, published ports or TCP listeners.
const dockerHost = ["--host", "unix:///var/run/docker.sock"];
const image = "postgres:16-alpine";
const hasPostgres =
  process.platform === "linux" &&
  spawnSync("docker", [...dockerHost, "image", "inspect", image], {
    stdio: "ignore",
    timeout: 3000,
  }).status === 0;

function docker(...args: string[]) {
  return execFileSync("docker", [...dockerHost, ...args], {
    encoding: "utf8",
    timeout: 15000,
  }).trim();
}

const owner = {
  kind: "video",
  user: { id: 1 },
  key: { id: 1, key: "first", providerGroup: "default" },
  provider: { id: 1, providerType: "openai-compatible", costMultiplier: 1 },
  model: "test-video",
} as VideoActor;
const otherKey = { ...owner, key: { ...owner.key, id: 2, key: "second" } };
const otherUser = {
  ...owner,
  user: { ...owner.user, id: 2 },
  key: { ...owner.key, id: 3, key: "third" },
};
const quote: VideoQuote = {
  seconds: 5,
  size: "640x480",
  tier: "small",
  costUsd: "2.500000000000000",
  costMultiplier: 2,
  groupCostMultiplier: 1.25,
};
const queued: VideoUpdate = {
  id: "upstream",
  status: "queued",
  progress: 0,
  completedAt: null,
  expiresAt: null,
};
const completed = { ...queued, status: "completed", progress: 100 } as const;

// The only application boundaries substituted are authentication and non-DB cache effects.
describe.skipIf(!hasPostgres)("video jobs on isolated PostgreSQL", () => {
  let dir: string;
  let container: string;
  let sql: postgres.Sql;
  let jobs: typeof Jobs;
  let capturedQueries: string[] | undefined;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), "video-pg-"));
    const socket = join(dir, "socket");
    await mkdir(socket);
    // The parent stays 0700. Allow only the container to create the Unix socket inside it.
    await chmod(socket, 0o777);
    container = docker(
      "run",
      "--detach",
      "--rm",
      "--pull=never",
      "--network=none",
      "--user=postgres",
      "--tmpfs=/scratch:rw,mode=1777,size=160m",
      `--volume=${socket}:/socket:Z`,
      "--entrypoint=sleep",
      image,
      "120"
    );
    docker(
      "exec",
      container,
      "initdb",
      "-D",
      "/scratch/data",
      "--no-sync",
      "--locale=C",
      "-E",
      "UTF8"
    );
    docker(
      "exec",
      container,
      "pg_ctl",
      "-D",
      "/scratch/data",
      "-l",
      "/scratch/server.log",
      "-w",
      "-o",
      "-h '' -k /socket -F -c shared_buffers=8MB -c max_connections=12",
      "start"
    );
    sql = postgres({
      host: socket,
      port: 5432,
      database: "postgres",
      username: "postgres",
      ssl: false,
      max: 8,
      onnotice: () => {},
    });
    const db = drizzle(sql, {
      logger: { logQuery: (query) => capturedQueries?.push(query) },
    });
    await migrate(db, { migrationsFolder: "drizzle" });
    await sql`
      INSERT INTO users (id, name) VALUES (1, 'one'), (2, 'two')`;
    await sql`
      INSERT INTO keys (id, user_id, key, name)
      VALUES (1, 1, 'first', 'one'), (2, 1, 'second', 'two'), (3, 2, 'third', 'three')`;
    await sql`
      INSERT INTO provider_vendors (id, website_domain) VALUES (1, 'example.invalid')`;
    await sql`
      INSERT INTO providers (id, name, url, key, provider_vendor_id)
      VALUES (1, 'test', 'https://example.invalid', 'test', 1)`;
    await sql`
      INSERT INTO model_prices (model_name, price_data, source)
      VALUES (${owner.model}, '{"video_cost_per_second":{"small":0.5}}', 'manual')`;
    // Load the repository only after replacing the app's pool with the temporary socket.
    vi.doMock("@/drizzle/db", () => ({ db }));
    jobs = await import("@/app/v1/_lib/video/jobs");
  }, 30000);

  afterAll(async () => {
    try {
      await sql?.end({ timeout: 2 });
      if (container) docker("rm", "--force", container);
    } finally {
      if (dir) await rm(dir, { recursive: true, force: true });
      vi.doUnmock("@/drizzle/db");
    }
  });

  beforeEach(async () => {
    await sql`TRUNCATE video_jobs, message_request, usage_ledger`;
  });

  async function bind(id: string, actor = owner, upstreamId = id) {
    const reservation = await jobs.reserveJob(actor, id, quote);
    await jobs.updateJob(reservation, { ...queued, id: upstreamId });
    await jobs.releaseSubmission(reservation);
    return (await jobs.findJob(actor, id))!;
  }

  test("rejects overlap and attribute conflicts, preserving an ambiguous hold and its original quote", async () => {
    const attempts = await Promise.allSettled([
      jobs.reserveJob(owner, "same", quote),
      jobs.reserveJob(owner, "same", quote),
    ]);
    const first = attempts.find((r) => r.status === "fulfilled")!;
    expect(attempts).toContainEqual(
      expect.objectContaining({ reason: expect.objectContaining({ status: 409 }) })
    );
    expect(await jobs.findJob(owner, "same")).toBeNull();
    expect(await jobs.listJobs(owner, null, 2, "desc")).toEqual([]);
    expect(await jobs.pendingJobs(2)).toEqual([]);
    await jobs.releaseSubmission(first.value);
    for (const actor of [
      otherKey,
      otherUser,
      { ...owner, model: "another" },
      { ...owner, provider: { ...owner.provider, id: 2 } },
    ]) {
      await expect(jobs.reserveJob(actor, "same", quote)).rejects.toMatchObject({ status: 409 });
    }
    for (const changes of [{ size: "480x640" }, { seconds: 6 }]) {
      await expect(jobs.reserveJob(owner, "same", { ...quote, ...changes })).rejects.toMatchObject({
        status: 409,
      });
    }
    const retry = await jobs.reserveJob(owner, "same", {
      ...quote,
      costUsd: "1",
      costMultiplier: 1,
    });
    await jobs.rejectSubmission(first.value);
    await jobs.rejectSubmission(retry);
    await jobs.releaseSubmission(retry);
    const final = await jobs.reserveJob(owner, "same", { ...quote, costUsd: "3" });
    expect(final).toMatchObject({
      costUsd: quote.costUsd,
      costMultiplier: 2,
      groupCostMultiplier: 1.25,
    });
    await jobs.updateJob(final, queued);
    await jobs.rejectSubmission(final);
    expect(await jobs.findJob(owner, "same")).toMatchObject({ upstreamId: queued.id });
  });

  test("keeps the first admission if another caller wins while pricing a new key", async () => {
    const replay = await jobs.reserveJob(owner, "concurrent-defaults", {
      seconds: quote.seconds,
      size: quote.size,
      quote: async () => {
        const winner = await jobs.reserveJob(owner, "concurrent-defaults", quote);
        await jobs.releaseSubmission(winner);
        return { ...quote, costUsd: "9" };
      },
    });
    expect(replay).toMatchObject({
      size: quote.size,
      seconds: quote.seconds,
      costUsd: quote.costUsd,
    });
    await jobs.releaseSubmission(replay);
    const unavailable = vi.fn(async () => {
      throw new Error("Pricing unavailable");
    });
    const matched = await jobs.reserveJob(owner, replay.id, {
      seconds: "+005",
      size: "640X480",
      quote: unavailable,
    });
    await jobs.releaseSubmission(matched);
    await expect(
      jobs.reserveJob(otherKey, replay.id, {
        seconds: quote.seconds,
        size: quote.size,
        quote: unavailable,
      })
    ).rejects.toMatchObject({ status: 409 });
    expect(unavailable).not.toHaveBeenCalled();
  });

  test("expires a crashed POST lease without letting a stale request bind or release its successor", async () => {
    const stale = await jobs.reserveJob(owner, "crash", quote);
    await sql`UPDATE video_jobs SET submission_until = now() - interval '1 second'`;
    const retry = await jobs.reserveJob(owner, "crash", quote);
    await jobs.releaseSubmission(stale);
    await expect(jobs.updateJob(stale, queued)).rejects.toMatchObject({ status: 409 });
    await expect(jobs.reserveJob(owner, "crash", quote)).rejects.toMatchObject({ status: 409 });
    await jobs.updateJob(retry, queued);
    await expect(jobs.updateJob(retry, { ...queued, id: "wrong" })).rejects.toMatchObject({
      status: 409,
    });
  });

  test("enforces four outstanding jobs across keys and releases only a definitively rejected new hold", async () => {
    const attempts = await Promise.allSettled(
      Array.from({ length: 8 }, (_, i) =>
        jobs.reserveJob(i % 2 ? owner : otherKey, `job-${i}`, quote)
      )
    );
    const admitted = attempts.filter((r) => r.status === "fulfilled");
    expect(admitted).toHaveLength(4);
    for (const result of attempts) {
      if (result.status === "rejected")
        expect(result.reason).toMatchObject({ status: 429, code: "queue_full" });
    }
    await jobs.rejectSubmission(admitted[0].value);
    expect(await jobs.reserveJob(owner, "another", quote)).toMatchObject({ id: "another" });
    expect(await jobs.reserveJob(otherUser, "different", quote)).toMatchObject({ id: "different" });
  });

  test("serializes provider spend across users, including through hold-to-ledger conversion", async () => {
    const actors = [owner, otherUser].map((actor) => ({
      ...actor,
      provider: { ...actor.provider, limitTotalUsd: 2.5 },
    }));
    const attempts = await Promise.allSettled(
      actors.map((actor) => jobs.reserveJob(actor, `job-${actor.user.id}`, quote))
    );
    const winner = attempts.findIndex((r) => r.status === "fulfilled");
    expect(attempts[1 - winner]).toMatchObject({ reason: { code: "video_quota_exceeded" } });
    const admitted = attempts.find((r) => r.status === "fulfilled")!.value;
    await Promise.all([
      jobs.updateJob(admitted, completed),
      expect(jobs.reserveJob(actors[1 - winner], "race", quote)).rejects.toMatchObject({
        status: 429,
      }),
    ]);
    await expect(jobs.reserveJob(actors[1 - winner], "later", quote)).rejects.toMatchObject({
      status: 429,
    });
    for (const scope of ["key", "user"] as const) {
      const actor = actors[winner];
      await expect(
        jobs.reserveJob(
          {
            ...actor,
            provider: owner.provider,
            [scope]: { ...actor[scope], limitTotalUsd: 2.5 },
          },
          `limit-${scope}`,
          quote
        )
      ).rejects.toMatchObject({ status: 429 });
    }
  });

  test("ordinary traffic sees video holds and charges even after video and log deletion", async () => {
    // Resolve against the isolated pool, not the configured application database.
    const { sharedVideoLimit } = await import("@/app/v1/_lib/video/costs");
    const actor = { ...owner, key: { ...owner.key, limitTotalUsd: 2.5 } };
    const other = { ...otherKey, key: { ...otherKey.key, limitTotalUsd: 2.5 } };
    expect(await sharedVideoLimit(actor)).toBeNull();
    const job = await bind("shared", actor, queued.id);
    expect(await sharedVideoLimit(actor)).not.toBeNull();
    expect(await sharedVideoLimit(other)).toBeNull();
    expect(
      await sharedVideoLimit({ ...other, user: { ...other.user, limitTotalUsd: 2.5 } })
    ).not.toBeNull();
    await jobs.updateJob(job, completed);
    const lock = await jobs.beginDelete(job);
    await jobs.removeJob(lock);
    await sql`DELETE FROM message_request`;
    expect(await sharedVideoLimit(actor)).not.toBeNull();
  });

  test("an ordinary check during settlement sees the hold, then exactly one charge", async () => {
    // These imports must use the temporary pool installed in beforeAll.
    const { sharedVideoLimit } = await import("@/app/v1/_lib/video/costs");
    const actor = { ...owner, key: { ...owner.key, limitTotalUsd: 2.5 } };
    await sql`UPDATE keys SET limit_5h_reset_mode = 'fixed' WHERE id = 1`;
    try {
      const job = await bind("concurrent-budget", actor, queued.id);
      // Settlement has inserted the charge, but hasn't yet released the hold or committed.
      let during: number | undefined;
      getFixed5hOrdinaryCost.mockImplementationOnce(async () => {
        during = (await sharedVideoLimit(actor))?.current;
        return null;
      });
      await jobs.updateJob(job, completed);
      expect(during).toBe(2.5);
      expect(await sharedVideoLimit(actor)).toMatchObject({ current: 2.5 });
    } finally {
      await sql`UPDATE keys SET limit_5h_reset_mode = 'rolling' WHERE id = 1`;
    }
  });

  test("loads 2,000 admin quota rows in four statements with user-specific resets", async () => {
    const { getUserQuotaSnapshots } = await import(
      "@/app/[locale]/dashboard/quotas/users/_lib/get-user-quota-snapshots"
    );
    await sql`INSERT INTO users (id, name, deleted_at)
      SELECT id, 'quota ' || id, CASE WHEN id = 2100 THEN now() END FROM generate_series(101, 2100) id`;
    await sql`INSERT INTO usage_ledger
      (request_id, user_id, key, provider_id, final_provider_id, created_at, cost_usd, blocked_by, is_replay)
      SELECT -(id * 10 + n), id, 'first', 1, 1, '2025-02-01 10:00Z'::timestamptz + delta,
        cost, blocked_by, replay
      FROM generate_series(101, 2100) id CROSS JOIN (VALUES
        (1, interval '5 min', 1, NULL::varchar, false),
        (2, interval '30 min', 2, NULL, false),
        (3, interval '2 hour 11 min', 4, NULL, false),
        (4, interval '50 min', 8, 'quota', false),
        (5, interval '91 min', 16, NULL, true)
      ) AS v(n, delta, cost, blocked_by, replay)`;
    const quotaUsers = Array.from({ length: 2000 }, (_, i) => ({
      id: i + 101,
      rpm: null,
      dailyQuota: 10,
      dailyResetTime: "10:15",
      dailyResetMode: "fixed" as const,
      costResetAt: i % 2 === 0 ? new Date("2025-02-01T10:45:00Z") : null,
    }));
    // Fixed window starts at 10:15 or 10:45 and ends before the 12:11 charge.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2025-02-01T12:10:00Z"));
    try {
      capturedQueries = [];
      const snapshots = await getUserQuotaSnapshots(quotaUsers);
      expect(capturedQueries.filter((query) => query.includes("CROSS JOIN LATERAL"))).toHaveLength(
        4
      );
      expect(snapshots.size).toBe(1999);
      for (const { id, costResetAt } of quotaUsers.slice(0, -1)) {
        expect(snapshots.get(id)?.dailyCost.current).toBe(costResetAt ? 0 : 2);
      }
      expect(snapshots.has(2100)).toBe(false);
    } finally {
      capturedQueries = undefined;
      vi.useRealTimers();
      await sql`DELETE FROM users WHERE id BETWEEN 101 AND 2100`;
    }
  });

  test("keeps exact charges at both partial-hour edges and at overlapping resets", async () => {
    // Use the isolated database, including the real ledger and rollup triggers.
    const stats = await import("@/repository/statistics");
    const { sumLedgerQuotaCosts } = await import("@/repository/usage-ledger");
    const { sharedVideoLimit } = await import("@/app/v1/_lib/video/costs");
    await sql`INSERT INTO usage_ledger
      (request_id, user_id, key, provider_id, final_provider_id, created_at, cost_usd, endpoint)
      SELECT -n, 1, 'first', 2, 1, '2025-01-01 10:00Z'::timestamptz + delta, cost, endpoint
      FROM (VALUES
        (1, interval '15 min 0.122999 s', 1, NULL),
        (2, interval '15 min 0.123 s', 2, '/v1/videos'),
        (3, interval '59 min 59.999999 s', 4, '/v1/music'),
        (4, interval '1 hour', 8, '/v1/music'),
        (5, interval '2 hours', 16, '/v1/messages'),
        (6, interval '2 hours 20 min 0.456 s', 32, '/v1/messages'),
        (7, interval '1 hour', 64, '/V1/Responses/Compact///'),
        (8, interval '15 min 0.123 s', 128, '/V1/MESSAGES/COUNT_TOKENS/'),
        (9, interval '1 hour', NULL, NULL)
      ) AS v(n, delta, cost, endpoint)`;
    const start = new Date("2025-01-01T10:15:00.123Z");
    const middle = new Date("2025-01-01T11:00:00Z");
    const end = new Date("2025-01-01T12:20:00.456Z");
    expect(await stats.sumKeyCostInTimeRange(1, start, middle)).toBe(6);
    expect(await stats.sumUserCostInTimeRange(1, middle, end)).toBe(24);
    expect(await stats.sumProviderCostInTimeRange(1, start, end)).toBe(30);
    expect(await stats.sumProviderTotalCost(2)).toBe(0);
    expect(await stats.sumProviderTotalCost(1, start)).toBe(62);
    expect(await stats.sumKeyTotalCostBatchByIds([1, 2], Infinity, new Map([[1, start]]))).toEqual(
      new Map([
        [1, 62],
        [2, 0],
      ])
    );
    expect(await stats.sumUserTotalCostBatch([1, 2], Infinity, new Map([[1, middle]]))).toEqual(
      new Map([
        [1, 56],
        [2, 0],
      ])
    );
    const later = new Date("2025-01-01T10:45:00Z");
    for (const [startTime, endTime, expected] of [
      [start, end, 30],
      [start, later, 2],
      [later, middle, 4],
      [middle, new Date("2025-01-01T12:00Z"), 8],
      [start, start, 0],
      [end, start, 0],
    ] as const) {
      const batched = await stats.sumUserCostInTimeRangeBatch([
        { userId: 1, startTime, endTime },
        { userId: 2, startTime, endTime },
        { userId: 999, startTime, endTime },
      ]);
      expect(batched).toEqual(
        new Map([
          [1, expected],
          [2, 0],
        ])
      );
      expect(batched.get(1)).toBe(await stats.sumUserCostInTimeRange(1, startTime, endTime));
    }
    const costs = await sumLedgerQuotaCosts("key", "first", [
      { start, end },
      { start, end: later },
      { start: later, end: middle },
      { start, end: start },
    ]);
    expect(costs.map(Number)).toEqual([30, 2, 4, 0]);
    await bind("reset-budget");
    const key = { ...owner.key, costResetAt: start, limitTotalUsd: 64.5 };
    expect(await sharedVideoLimit({ ...owner, key })).toMatchObject({ current: 64.5 });
    expect(await stats.sumUserTotalCostBatch([1], Infinity)).toEqual(new Map([[1, 63]]));
    const expiry = new Date(start.getTime() + 5 * 60 * 60 * 1000);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(new Date("2025-01-01T14:00:00Z"));
      getFixed5hOrdinaryCost.mockResolvedValueOnce({ end: expiry, ordinaryUsd: "100" });
      // Two partial-hour jobs (2 + 4), one whole-hour song (8), and a live hold (2.5).
      expect(
        await sharedVideoLimit({
          ...owner,
          key: { ...key, costResetAt: null, limit5hResetMode: "fixed", limit5hUsd: 99 },
        })
      ).toMatchObject({ period: "5h", current: 116.5 });
      expect(
        await sharedVideoLimit({
          ...owner,
          key: { ...key, limit5hResetMode: "rolling", limit5hUsd: 60 },
        })
      ).toMatchObject({ period: "5h", current: 64.5 });
    } finally {
      vi.useRealTimers();
    }
  });

  test("applies only the net change of a mixed insert, conflict update and bulk reset", async () => {
    // Use the isolated pool configured in beforeAll.
    const { sumUserTotalCost } = await import("@/repository/statistics");
    await sql`INSERT INTO usage_ledger (request_id, user_id, key, provider_id, final_provider_id, cost_usd, created_at)
      VALUES (-1, 1, 'first', 1, 1, 1, now()), (-2, 1, 'first', 1, 1, 2, now())`;
    await sql`INSERT INTO usage_ledger (request_id, user_id, key, provider_id, final_provider_id, cost_usd, created_at)
      VALUES (-1, 1, 'first', 1, 1, 3, now()), (-3, 1, 'first', 1, 1, 4, now())
      ON CONFLICT (request_id) DO UPDATE SET cost_usd = EXCLUDED.cost_usd`;
    expect(await sumUserTotalCost(1, Infinity)).toBe(9);
    await sql`DELETE FROM usage_ledger WHERE request_id IN (-1, -3)`;
    expect(await sumUserTotalCost(1, Infinity)).toBe(2);
  });

  test("corrects re-attributed, excluded and deleted charges, including concurrent same-hour deltas", async () => {
    // Import against the test pool, not the configured application database.
    const stats = await import("@/repository/statistics");
    await Promise.all(
      Array.from(
        { length: 8 },
        (_, i) => sql`
      INSERT INTO usage_ledger (request_id, user_id, key, provider_id, final_provider_id, cost_usd, created_at)
      VALUES (${-i - 1}, 1, 'first', 1, 1, 0.125, '2025-01-01 01:00Z')`
      )
    );
    expect(await stats.sumUserTotalCost(1, Infinity)).toBe(1);
    await sql`UPDATE usage_ledger SET key = 'second', user_id = 2, final_provider_id = 2,
      created_at = '2025-01-02 02:00Z', cost_usd = 3, endpoint = '/v1/music' WHERE request_id = -1`;
    await sql`UPDATE usage_ledger SET blocked_by = 'warmup' WHERE request_id = -2`;
    await sql`UPDATE usage_ledger SET is_replay = true WHERE request_id = -3`;
    await sql`DELETE FROM usage_ledger WHERE request_id = -4`;
    await sql`UPDATE usage_ledger SET cost_usd = NULL WHERE request_id = -5`;
    await sql`UPDATE usage_ledger SET cost_usd = cost_usd + 0.125 WHERE request_id = -6`;
    expect(await stats.sumKeyTotalCost("first", Infinity)).toBe(0.5);
    expect(await stats.sumUserTotalCost(1, Infinity)).toBe(0.5);
    expect(await stats.sumProviderTotalCost(1)).toBe(0.5);
    expect(await stats.sumUserTotalCost(2, Infinity)).toBe(3);
    expect(await stats.sumKeyTotalCost("second", Infinity)).toBe(3);
    expect(await stats.sumProviderTotalCost(2, new Date("2025-01-02T02:00Z"))).toBe(3);
    await sql`TRUNCATE usage_ledger`;
    expect(await stats.sumUserTotalCost(2, Infinity)).toBe(0);
  });

  test("enforces an active fixed window after a lost cache update and frees it at reset", async () => {
    const actor: VideoActor = {
      ...owner,
      key: { ...owner.key, limit5hResetMode: "fixed", limit5hUsd: 2.5 },
    };
    await sql`UPDATE keys SET limit_5h_reset_mode = 'fixed' WHERE id = 1`;
    try {
      const job = await bind("fixed", actor, queued.id);
      trackCost.mockRejectedValueOnce(new Error("unavailable"));
      await jobs.updateJob(job, completed);
      expect(await sql`SELECT key_5h_until > now() AS active FROM video_jobs`).toEqual([
        { active: true },
      ]);
      await expect(jobs.reserveJob(actor, "same-window", quote)).rejects.toMatchObject({
        status: 429,
      });
      const [first] = await sql`SELECT key_5h_until FROM video_jobs WHERE id = 'fixed'`;
      const raisedLimit = { ...actor, key: { ...actor.key, limit5hUsd: 5 } };
      const second = await bind("second", raisedLimit);
      await jobs.updateJob(second, { ...completed, id: "second" });
      expect(trackCost).toHaveBeenCalledTimes(2);
      expect(trackCost.mock.calls[1][4].fixed5h.key).toMatchObject({
        expiresAtMs: new Date(first.key_5h_until).getTime(),
        usageUsd: expect.stringMatching(/^5(?:\.0+)?$/),
      });
      await sql`UPDATE video_jobs SET key_5h_until = now() - interval '1 minute'`;
      expect(await jobs.reserveJob(actor, "new-window", quote)).toMatchObject({ id: "new-window" });
    } finally {
      await sql`UPDATE keys SET limit_5h_reset_mode = 'rolling' WHERE id = 1`;
    }
  });

  test("inherits the ordinary fixed expiry and counts its opening charge after losing Redis", async () => {
    await sql`UPDATE keys SET limit_5h_reset_mode = 'fixed' WHERE id = 1`;
    try {
      const job = await bind("inherits");
      const opening = new Date(Date.now() - 200);
      const expiry = new Date(opening.getTime() + 5 * 60 * 60 * 1000);
      await sql`INSERT INTO message_request (user_id, provider_id, key, endpoint, cost_usd, created_at)
        VALUES (1, 1, 'first', '/v1/chat/completions', 2, ${opening.toISOString()})`;
      getFixed5hOrdinaryCost.mockResolvedValueOnce({ end: expiry, ordinaryUsd: "2" });
      await jobs.updateJob(job, { ...completed, id: "inherits" });
      const [row] = await sql`SELECT key_5h_until FROM video_jobs WHERE id = 'inherits'`;
      expect(new Date(row.key_5h_until)).toEqual(expiry);
      const actor: VideoActor = {
        ...owner,
        key: { ...owner.key, limit5hResetMode: "fixed", limit5hUsd: 6 },
      };
      // 2 ordinary + 2.5 video + 2.5 proposed would exceed 6, but fits 7.
      await expect(jobs.reserveJob(actor, "excess", quote)).rejects.toMatchObject({ status: 429 });
      actor.key.limit5hUsd = 7;
      expect(await jobs.reserveJob(actor, "fits", quote)).toMatchObject({ id: "fits" });
    } finally {
      await sql`UPDATE keys SET limit_5h_reset_mode = 'rolling' WHERE id = 1`;
    }
  });

  test("an ordinary charge predating its Redis window remains in budget before and after a video settles", async () => {
    await sql`UPDATE keys SET limit_5h_reset_mode = 'fixed' WHERE id = 1`;
    try {
      const opening = Date.now();
      const end = new Date(opening + 5 * 60 * 60 * 1000);
      await sql`INSERT INTO message_request (user_id, provider_id, key, endpoint, cost_usd, created_at)
        VALUES (1, 1, 'first', '/v1/chat/completions', 2, ${new Date(opening - 200).toISOString()})`;
      getFixed5hOrdinaryCost.mockResolvedValue({ end, ordinaryUsd: "2" });
      const actor: VideoActor = {
        ...owner,
        key: { ...owner.key, limit5hResetMode: "fixed", limit5hUsd: 4 },
      };
      await expect(jobs.reserveJob(actor, "too-much", quote)).rejects.toMatchObject({
        status: 429,
      });
      actor.key.limit5hUsd = 4.5;
      await jobs.updateJob(await bind("fits", actor), { ...completed, id: "fits" });
      actor.key.limit5hUsd = 6;
      await expect(jobs.reserveJob(actor, "excess", quote)).rejects.toMatchObject({ status: 429 });
      actor.key.limit5hUsd = 7;
      expect(await jobs.reserveJob(actor, "exact", quote)).toMatchObject({ id: "exact" });
    } finally {
      getFixed5hOrdinaryCost.mockResolvedValue(null);
      await sql`UPDATE keys SET limit_5h_reset_mode = 'rolling' WHERE id = 1`;
    }
  });

  test("full statistics reset invalidates only pre-cutoff user and key video charges", async () => {
    vi.stubEnv("VIDEO_PROVIDER_ID", "1");
    vi.stubEnv("VIDEO_MODEL_ID", owner.model);
    vi.doMock("@/lib/redis/cost-cache-cleanup", () => ({
      clearUserCostCache: async () => ({ cleanupFailed: false }),
    }));
    vi.doMock("@/lib/security/api-key-auth-cache", () => ({ invalidateCachedUser: vi.fn() }));
    await sql`UPDATE keys SET limit_5h_reset_mode = 'fixed'`;
    await sql`UPDATE users SET limit_5h_reset_mode = 'fixed'`;
    await sql`UPDATE providers SET limit_5h_reset_mode = 'fixed'`;
    try {
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(Date.now() - 30 * 60 * 1000);
      const { executeUserStatisticsReset } = await import(
        "@/lib/user-statistics-reset/reset-service"
      );
      for (const [id, actor] of [
        ["old", owner],
        ["second", otherKey],
        ["unrelated", otherUser],
      ] as const) {
        await jobs.updateJob(await bind(id, actor), { ...completed, id });
      }
      const pending = await bind("pending");
      const [{ cutoff }] = await sql`SELECT max(created_at) AS cutoff FROM usage_ledger`;
      vi.useRealTimers();
      // The first paid chat on another key starts the user window. The
      // first paid chat on this key starts its window; free rows start neither.
      await sql`
        INSERT INTO message_request (user_id, provider_id, key, endpoint, cost_usd, created_at)
        VALUES (1, 1, 'first', '/v1/chat/completions', 0, ${cutoff}::timestamptz + interval '1 minute'),
               (1, 1, 'second', '/v1/chat/completions', 2, ${cutoff}::timestamptz + interval '2 minutes'),
               (1, 1, 'first', '/v1/chat/completions', 1, ${cutoff}::timestamptz + interval '3 minutes')`;
      // A completion during the queued reset still belongs to the new window.
      await jobs.updateJob(await bind("new"), { ...completed, id: "new" });
      await executeUserStatisticsReset({ userId: 1, requestedAt: new Date(cutoff).toISOString() });
      expect(
        await sql`
        SELECT id, status, key_5h_until, user_5h_until, provider_5h_until IS NOT NULL AS provider
        FROM video_jobs WHERE id IN ('old', 'second', 'pending') ORDER BY id
      `
      ).toEqual([
        { id: "old", status: "completed", key_5h_until: null, user_5h_until: null, provider: true },
        {
          id: "pending",
          status: "queued",
          key_5h_until: null,
          user_5h_until: null,
          provider: false,
        },
        {
          id: "second",
          status: "completed",
          key_5h_until: null,
          user_5h_until: null,
          provider: true,
        },
      ]);
      expect(
        await sql`
        SELECT j.id FROM video_jobs j JOIN usage_ledger l ON j.request_id = l.request_id
        WHERE j.key_5h_until = l.created_at + interval '5 hours'
          AND j.user_5h_until = j.key_5h_until ORDER BY j.id
      `
      ).toEqual([{ id: "unrelated" }]);
      expect(
        await sql`
        SELECT key_5h_until = ${cutoff}::timestamptz + interval '5 hours 3 minutes' AS key_window,
               user_5h_until = ${cutoff}::timestamptz + interval '5 hours 2 minutes' AS user_window
        FROM video_jobs WHERE id = 'new'`
      ).toEqual([{ key_window: true, user_window: true }]);
      const actor: VideoActor = {
        ...owner,
        key: { ...owner.key, limit5hResetMode: "fixed", limit5hUsd: 5 },
      };
      const withHold = { ...actor, key: { ...actor.key, limit5hUsd: 6 } };
      await expect(jobs.reserveJob(withHold, "over-budget", quote)).rejects.toMatchObject({
        status: 429,
      });
      await jobs.updateJob(pending, { ...queued, id: "pending", status: "failed" });
      // Key spend is 3.5, user spend is 5.5, and the next video costs 2.5.
      await expect(jobs.reserveJob(actor, "key-over", quote)).rejects.toMatchObject({
        status: 429,
      });
      const userLimited: VideoActor = {
        ...owner,
        user: { ...owner.user, limit5hResetMode: "fixed", limit5hUsd: 7 },
      };
      await expect(jobs.reserveJob(userLimited, "user-over", quote)).rejects.toMatchObject({
        status: 429,
      });
      const exact = {
        ...actor,
        key: { ...actor.key, limit5hUsd: 6 },
        user: { ...userLimited.user, limit5hUsd: 8 },
      };
      const available = await jobs.reserveJob(exact, "available", quote);
      expect(available).toMatchObject({ id: "available" });
      await jobs.rejectSubmission(available);
      // Both shared windows expire before five hours from the video charge.
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(cutoff).getTime() + (5 * 60 + 4) * 60_000);
      const expired: VideoActor = {
        ...actor,
        key: { ...actor.key, limit5hUsd: 2.5 },
        user: { ...userLimited.user, limit5hUsd: 2.5 },
      };
      expect(await jobs.reserveJob(expired, "expired-window", quote)).toMatchObject({
        id: "expired-window",
      });
    } finally {
      vi.useRealTimers();
      await sql`UPDATE keys SET limit_5h_reset_mode = 'rolling'`;
      await sql`UPDATE users SET limit_5h_reset_mode = 'rolling'`;
      await sql`UPDATE providers SET limit_5h_reset_mode = 'rolling'`;
      vi.doUnmock("@/lib/redis/cost-cache-cleanup");
      vi.doUnmock("@/lib/security/api-key-auth-cache");
      vi.stubEnv("VIDEO_PROVIDER_ID", "");
      vi.stubEnv("VIDEO_MODEL_ID", "");
    }
  });

  test("scopes both cursor and results, including timestamp ties, expiry and both directions", async () => {
    for (const id of ["a", "c", "b"]) await bind(id);
    const expired = await bind("expired");
    await jobs.updateJob(expired, { ...queued, id: "expired", status: "failed", expiresAt: 1 });
    await bind("other", otherKey);
    await sql`UPDATE video_jobs SET created_at = now()`;
    expect(await jobs.findJob(owner, "expired")).toBeNull();
    expect(await jobs.findJob(otherKey, "b")).toBeNull();
    expect(await jobs.findJob(otherUser, "c")).toBeNull();
    expect(await jobs.listJobs(owner, "other", 2, "asc")).toEqual([]);
    expect(await jobs.listJobs(owner, "missing", 2, "desc")).toEqual([]);
    for (const order of ["asc", "desc"] as const) {
      const ids = order === "asc" ? ["a", "b", "c"] : ["c", "b", "a"];
      expect((await jobs.listJobs(owner, null, 2, order)).map((j) => j.id)).toEqual(
        ids.slice(0, 2)
      );
      expect((await jobs.listJobs(owner, "b", 2, order)).map((j) => j.id)).toEqual(ids.slice(2));
    }
  });

  test("claims disjoint worker pages, rotates failures fairly and skips locked rows", async () => {
    for (const id of ["a", "b", "c", "d"]) await bind(id);
    await jobs.reserveJob(otherUser, "unbound", quote);
    await sql`UPDATE video_jobs SET next_poll_at = now()`;
    await sql.begin(async (tx) => {
      await tx`SELECT id FROM video_jobs WHERE id = 'a' FOR UPDATE`;
      const pages = await Promise.all([jobs.pendingJobs(1), jobs.pendingJobs(1)]);
      expect(
        pages
          .flat()
          .map((j) => j.id)
          .sort()
      ).toEqual(["b", "c"]);
    });
    expect((await jobs.pendingJobs(8)).map((j) => j.id)).toEqual(["a", "d"]);
    expect(await jobs.pendingJobs(8)).toEqual([]);
    await sql`UPDATE video_jobs SET next_poll_at = next_poll_at - interval '3 minutes'`;
    expect((await jobs.pendingJobs(2)).map((j) => j.id).sort()).toEqual(["b", "c"]);
  });

  test("retires abandoned jobs without reviving their keys or dropping active leases", async () => {
    const lost = await jobs.reserveJob(owner, "lost", quote);
    await jobs.releaseSubmission(lost);
    await jobs.reserveJob(owner, "upload", quote);
    const recent = await bind("recent");
    const missing = await bind("missing");
    await sql`UPDATE video_jobs SET last_observed_at = now() - interval '25 hours'`;
    await sql`UPDATE video_jobs SET last_observed_at = now() - interval '49 hours' WHERE id = 'missing'`;
    await expect(jobs.reserveJob(owner, "recent", quote)).rejects.toMatchObject({ status: 409 });
    expect((await jobs.pendingJobs(8)).map((j) => j.id).sort()).toEqual(["missing", "recent"]);
    expect(await jobs.findJob(owner, missing.id)).toMatchObject({ status: "queued" });
    await jobs.retireMissingJob(recent);
    await jobs.retireMissingJob(missing);
    expect(await sql`SELECT id FROM video_jobs WHERE deleted_at IS NOT NULL ORDER BY id`).toEqual([
      { id: "lost" },
      { id: "missing" },
    ]);
    await expect(jobs.reserveJob(owner, "lost", quote)).rejects.toMatchObject({ status: 409 });
    await expect(jobs.updateJob(missing, completed)).rejects.toMatchObject({ status: 404 });
    expect(await jobs.reserveJob(owner, "replacement", quote)).toMatchObject({ id: "replacement" });
  });

  test("preserves an old bound job across outages and ignores a late not_found after recovery", async () => {
    const job = await bind("late", owner, queued.id);
    await sql`UPDATE video_jobs SET last_observed_at = now() - interval '3 days'`;
    const [claim] = await jobs.pendingJobs(8);
    expect(claim.id).toBe(job.id);
    await sql`UPDATE video_jobs SET next_poll_at = now()`;
    const [retry] = await jobs.pendingJobs(8);
    await jobs.updateJob(retry, { ...queued, status: "in_progress", progress: 5 });
    await jobs.retireMissingJob(claim);
    expect(await jobs.findJob(owner, job.id)).toMatchObject({ status: "in_progress" });
    await jobs.updateJob(job, completed);
    expect(await sql`SELECT cost_usd FROM usage_ledger`).toEqual([{ cost_usd: quote.costUsd }]);
  });

  test("rejects mismatched provider dimensions before binding or settling a job", async () => {
    // Load against the temporary database so the real settlement path is exercised.
    const { syncVideo } = await import("@/app/v1/_lib/video/sync");
    const pending = await jobs.reserveJob(owner, "drift", quote);
    const data = {
      ...completed,
      object: "video",
      model: owner.model,
      seconds: quote.seconds,
      size: quote.size,
    };
    await expect(syncVideo(pending, { ...data, seconds: 7 })).rejects.toMatchObject({
      status: 502,
    });
    expect(await jobs.findJob(owner, pending.id)).toBeNull();
    const bound = await jobs.updateJob(pending, queued);
    await expect(syncVideo(bound, { ...data, size: "480x640" })).rejects.toMatchObject({
      status: 502,
    });
    expect(await jobs.findJob(owner, pending.id)).toMatchObject({ status: "queued" });
    expect(await sql`SELECT id FROM usage_ledger`).toEqual([]);
    expect(trackCost).not.toHaveBeenCalled();
    expect(await syncVideo(bound, data)).toMatchObject({ status: "completed" });
    expect(trackCost).toHaveBeenCalledOnce();
  });

  test("keeps cancellation terminal under repeated updates and releases the hold without charging", async () => {
    const job = await bind("cancelled", owner, queued.id);
    await expect(sql`UPDATE video_jobs SET cancelled = true`).rejects.toMatchObject({
      constraint_name: "video_jobs_cancellation",
    });
    const cancellation = { ...queued, status: "failed", cancelled: true } as const;
    await Promise.all([jobs.updateJob(job, cancellation), jobs.updateJob(job, cancellation)]);
    expect(await jobs.updateJob(job, completed)).toMatchObject({
      status: "failed",
      cancelled: true,
    });
    expect(await jobs.findJob(owner, job.id)).toMatchObject({ status: "failed", cancelled: true });
    expect(await jobs.pendingJobs(8)).toEqual([]);
    expect(await sql`SELECT id FROM usage_ledger`).toEqual([]);
    const actor = { ...owner, key: { ...owner.key, limitTotalUsd: 2.5 } };
    expect(await jobs.reserveJob(actor, "replacement", quote)).toMatchObject({ id: "replacement" });
  });

  test("preserves forward progress and final failure, releases holds without billing failed work", async () => {
    const job = await bind("failed", owner, queued.id);
    await jobs.updateJob(job, { ...queued, status: "in_progress", progress: 60 });
    expect(await jobs.updateJob(job, queued)).toMatchObject({
      status: "in_progress",
      progress: 60,
    });
    await jobs.updateJob(job, { ...queued, status: "failed" });
    expect(await jobs.updateJob(job, completed)).toMatchObject({ status: "failed" });
    expect(await jobs.pendingJobs(2)).toEqual([]);
    expect(await sql`SELECT id FROM usage_ledger`).toEqual([]);
    expect(
      await jobs.reserveJob({ ...owner, user: { ...owner.user, limitTotalUsd: 2.5 } }, "new", quote)
    ).toMatchObject({ id: "new" });
  });

  test("settles concurrent completion exactly once and keeps the linked ledger after log and job deletion", async () => {
    const job = await bind("bill", owner, queued.id);
    // Job views expose only Unix seconds. Settlement needs the locked row's precise timestamp.
    await sql`UPDATE video_jobs SET created_at = date_trunc('second', now()) - interval '12.345 seconds'`;
    const results = await Promise.all(
      Array.from({ length: 6 }, () => jobs.updateJob(job, completed))
    );
    expect(results.every((result) => result.status === "completed")).toBe(true);
    expect(trackCost).toHaveBeenCalledOnce();
    expect(settleLeaseBudgets).toHaveBeenCalledOnce();
    expect(await jobs.updateJob(job, queued)).toMatchObject({ status: "completed", progress: 100 });
    const [request] = await sql`
      SELECT m.id, m.duration_ms, l.duration_ms AS ledger_ms, m.ttfb_ms, m.first_byte_ms,
        (extract(epoch FROM m.created_at - j.created_at) * 1000)::int AS elapsed_ms
      FROM video_jobs j JOIN usage_ledger l USING (request_id)
      JOIN message_request m ON m.id = j.request_id`;
    expect(request.elapsed_ms).toBeGreaterThanOrEqual(12_345);
    expect(request).toMatchObject({
      duration_ms: request.elapsed_ms,
      ledger_ms: request.elapsed_ms,
      ttfb_ms: null,
      first_byte_ms: null,
    });
    await sql`DELETE FROM message_request WHERE id = ${request.id}`;
    const lock = await jobs.beginDelete(job);
    await jobs.removeJob(lock);
    await jobs.releaseSubmission(lock);
    expect(await jobs.findJob(owner, job.id)).toBeNull();
    await expect(jobs.reserveJob(owner, job.id, quote)).rejects.toMatchObject({ status: 409 });
    await expect(jobs.updateJob(job, completed)).rejects.toMatchObject({ status: 404 });
    expect(
      await sql`
      SELECT j.request_id, l.cost_usd, l.cost_multiplier, l.group_cost_multiplier, l.endpoint
      FROM video_jobs j JOIN usage_ledger l USING (request_id)
      WHERE j.deleted_at IS NOT NULL AND j.status = 'completed'`
    ).toEqual([
      {
        request_id: request.id,
        cost_usd: quote.costUsd,
        cost_multiplier: "2.0000",
        group_cost_multiplier: "1.2500",
        endpoint: "/v1/videos",
      },
    ]);
  });

  test("settles very late completions without overflowing the usage duration", async () => {
    const job = await bind("late", owner, queued.id);
    await sql`UPDATE video_jobs SET created_at = now() - interval '30 days'`;
    await jobs.updateJob(job, completed);
    expect(await sql`SELECT duration_ms, cost_usd FROM usage_ledger`).toEqual([
      { duration_ms: 2_147_483_647, cost_usd: quote.costUsd },
    ]);
  });

  test("refuses to complete without the usage ledger projection", async () => {
    const job = await bind("projection", owner, queued.id);
    await sql`ALTER TABLE message_request DISABLE TRIGGER USER`;
    try {
      await expect(jobs.updateJob(job, completed)).rejects.toMatchObject({ status: 503 });
      expect(await jobs.findJob(owner, job.id)).toMatchObject({ status: "queued" });
      expect(await sql`SELECT id FROM message_request`).toEqual([]);
      expect(trackCost).not.toHaveBeenCalled();
    } finally {
      await sql`ALTER TABLE message_request ENABLE TRIGGER USER`;
    }
  });

  test("rolls back settlement and its trigger effects if the state transition fails, then retries cleanly", async () => {
    const job = await bind("rollback", owner, queued.id);
    await sql`ALTER TABLE video_jobs ADD CONSTRAINT fail_charge CHECK (request_id IS NULL)`;
    try {
      await expect(jobs.updateJob(job, completed)).rejects.toThrow();
      expect(await jobs.findJob(owner, job.id)).toMatchObject({ status: "queued" });
      expect(await sql`SELECT id FROM message_request`).toEqual([]);
      expect(await sql`SELECT id FROM usage_ledger`).toEqual([]);
      expect(trackCost).not.toHaveBeenCalled();
    } finally {
      await sql`ALTER TABLE video_jobs DROP CONSTRAINT fail_charge`;
    }
    expect(await jobs.updateJob(job, completed)).toMatchObject({ status: "completed" });
    expect(trackCost).toHaveBeenCalledOnce();
  });

  test("restores replays after definite refusal but fences a previous ambiguous DELETE", async () => {
    const job = await bind("cancel");
    const retry = await jobs.reserveJob(owner, job.id, quote);
    await expect(jobs.beginDelete(job)).rejects.toMatchObject({ status: 409 });
    await jobs.releaseSubmission(retry);
    const lock = await jobs.beginDelete(job);
    await expect(jobs.beginDelete(job)).rejects.toMatchObject({ status: 409 });
    await expect(jobs.removeJob(lock)).rejects.toMatchObject({ status: 409 });
    await jobs.restoreDelete(lock);
    await jobs.releaseSubmission(lock);
    const replay = await jobs.reserveJob(owner, job.id, quote);
    await jobs.releaseSubmission(replay);
    const ambiguous = await jobs.beginDelete(job);
    await jobs.restoreDelete(lock);
    await jobs.releaseSubmission(ambiguous);
    const refused = await jobs.beginDelete(job);
    await jobs.restoreDelete(refused);
    await jobs.releaseSubmission(refused);
    await expect(jobs.reserveJob(owner, job.id, quote)).rejects.toMatchObject({ status: 409 });
    await jobs.updateJob(job, { ...queued, id: job.upstreamId!, status: "failed" });
    const second = await jobs.beginDelete(job);
    await expect(jobs.removeJob(lock)).rejects.toMatchObject({ status: 409 });
    await jobs.removeJob(second);
    expect(await jobs.listJobs(owner, null, 5, "asc")).toEqual([]);
    expect(await jobs.pendingJobs(5)).toEqual([]);
    expect(await sql`SELECT id FROM usage_ledger`).toEqual([]);
    expect(
      await jobs.reserveJob(
        { ...owner, user: { ...owner.user, limitTotalUsd: 2.5 } },
        "next",
        quote
      )
    ).toMatchObject({ id: "next" });
  });

  test("scheduled cost alerts match individual sums across split hours in four database reads", async () => {
    // Load these readers only after replacing the configured pool with the temporary socket.
    const { generateCostAlerts } = await import("@/lib/notification/tasks/cost-alert");
    const { getTimeRangeForPeriod } = await import("@/lib/rate-limit/time-utils");
    const { resolveSystemTimezone } = await import("@/lib/utils/timezone");
    const { sumKeyCostInTimeRange, sumProviderCostInTimeRange } = await import(
      "@/repository/statistics"
    );
    const timezone = vi.mocked(resolveSystemTimezone).mockResolvedValue("Asia/Kathmandu");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2025-07-01T06:12:34.567Z"));
    try {
      // Fixed reset and a disabled/deleted key with positive limits are intentionally
      // included by the existing scheduled (not enforcement) policy.
      await sql`INSERT INTO keys (id, user_id, key, name, limit_5h_usd, limit_weekly_usd,
        limit_monthly_usd, limit_5h_reset_mode, is_enabled, deleted_at, cost_reset_at) VALUES
        (11, 1, 'secret-one', 'one-alert', 10, 15, 16, 'fixed', false, now(), now()),
        (12, 1, 'secret-two', 'two-alert', 0, NULL, 10, 'rolling', true, NULL, NULL)`;
      await sql`INSERT INTO providers (id, name, url, key, provider_vendor_id, limit_weekly_usd,
        limit_monthly_usd) VALUES
        (11, 'first-provider', 'https://example.invalid', 'test', 1, 10, 20),
        (12, 'last-provider', 'https://example.invalid', 'test', 1, 15, 16)`;
      await sql`INSERT INTO usage_ledger (request_id, user_id, key, provider_id, final_provider_id,
        endpoint, cost_usd, created_at, blocked_by, is_replay) VALUES
        (-1, 1, 'secret-one', 11, 12, NULL, 1, '2025-06-29 18:15:00Z', NULL, false),
        (-2, 1, 'secret-one', 11, 12, NULL, 2, '2025-06-30 18:15:00Z', NULL, false),
        (-3, 1, 'secret-one', 11, 12, '/v1/videos', 3, '2025-07-01 01:12:34.566Z', NULL, false),
        (-4, 1, 'secret-one', 11, 12, '/v1/music', 4, '2025-07-01 01:12:34.567Z', NULL, false),
        (-5, 1, 'secret-one', 11, 12, NULL, 4, '2025-07-01 03:00:00Z', NULL, false),
        (-6, 1, 'secret-one', 11, 12, NULL, 100, '2025-07-01 06:12:34.567Z', NULL, false),
        (-7, 1, 'secret-one', 11, 12, NULL, 100, '2025-06-29 18:14:59.999Z', NULL, false),
        (-8, 1, 'secret-one', 11, 12, NULL, 100, '2025-07-01 06:00:00Z', 'warmup', false),
        (-9, 1, 'secret-one', 11, 12, NULL, 100, '2025-07-01 02:00:00Z', NULL, true),
        (-10, 1, 'secret-one', 11, 12, '/v1/RESPONSES/COMPACT/', 100, '2025-07-01 06:00:00Z', NULL, false),
        (-11, 1, 'secret-two', 11, 11, NULL, 7.99, '2025-07-01 04:00:00Z', NULL, false),
        (-12, 2, 'third', 11, 11, NULL, 1, '2025-07-01 04:00:00Z', NULL, false)`;
      const threshold = 0.8;
      const [fiveHours, week, month] = await Promise.all([
        getTimeRangeForPeriod("5h"),
        getTimeRangeForPeriod("weekly"),
        getTimeRangeForPeriod("monthly"),
      ]);
      capturedQueries = [];
      const legacyCosts = await Promise.all([
        sumKeyCostInTimeRange(11, fiveHours.startTime, fiveHours.endTime),
        sumKeyCostInTimeRange(11, week.startTime, week.endTime),
        sumKeyCostInTimeRange(11, month.startTime, month.endTime),
        sumKeyCostInTimeRange(12, month.startTime, month.endTime),
        sumProviderCostInTimeRange(11, week.startTime, week.endTime),
        sumProviderCostInTimeRange(11, month.startTime, month.endTime),
        sumProviderCostInTimeRange(12, week.startTime, week.endTime),
        sumProviderCostInTimeRange(12, month.startTime, month.endTime),
      ]);
      expect(legacyCosts).toEqual([8, 14, 13, 7.99, 8.99, 8.99, 14, 13]);
      expect(capturedQueries.filter((query) => query.includes('"usage_cost_hourly"'))).toHaveLength(
        8
      );
      capturedQueries = [];
      const alerts = await generateCostAlerts(threshold);
      expect(alerts).toEqual(
        [
          ["user", 11, "one-alert", legacyCosts[0], 10, "5小时"],
          ["user", 11, "one-alert", legacyCosts[1], 15, "本周"],
          ["user", 11, "one-alert", legacyCosts[2], 16, "本月"],
          ["provider", 11, "first-provider", legacyCosts[4], 10, "本周"],
          ["provider", 12, "last-provider", legacyCosts[6], 15, "本周"],
          ["provider", 12, "last-provider", legacyCosts[7], 16, "本月"],
        ].map(([targetType, targetId, targetName, currentCost, quotaLimit, period]) => ({
          targetType,
          targetId,
          targetName,
          currentCost,
          quotaLimit,
          period,
          threshold,
        }))
      );
      expect(capturedQueries).toHaveLength(4);
      expect(capturedQueries.filter((query) => query.includes('"usage_cost_hourly"'))).toHaveLength(
        2
      );
    } finally {
      capturedQueries = undefined;
      vi.useRealTimers();
      timezone.mockResolvedValue("UTC");
      await sql`DELETE FROM keys WHERE id IN (11, 12)`;
      await sql`DELETE FROM providers WHERE id IN (11, 12)`;
    }
  });

  test("scheduled alerts cover owners beyond one bounded ledger batch", async () => {
    // The test pool is installed by beforeAll; do not hoist the reader import.
    const { generateCostAlerts } = await import("@/lib/notification/tasks/cost-alert");
    const ids = await sql<{ id: number }[]>`
      INSERT INTO keys (id, user_id, key, name, limit_5h_usd)
      SELECT i, 1, 'batch-' || i, 'batch-' || i, 1
      FROM generate_series(1001, 1257) i RETURNING id`;
    try {
      await sql`INSERT INTO usage_ledger (request_id, user_id, key, provider_id, final_provider_id,
        cost_usd, created_at) VALUES (-1, 1, 'batch-1257', 1, 1, 1, now() - interval '1 minute')`;
      capturedQueries = [];
      const alerts = await generateCostAlerts(0.8);
      expect(alerts.map(({ targetId, currentCost }) => [targetId, currentCost])).toEqual([
        [1257, 1],
      ]);
      expect(capturedQueries).toHaveLength(4);
      expect(capturedQueries.filter((query) => query.includes('"usage_cost_hourly"'))).toHaveLength(
        2
      );
    } finally {
      capturedQueries = undefined;
      await sql`DELETE FROM keys WHERE id IN ${sql(ids.map(({ id }) => id))}`;
    }
  });

  test("HTTP upload, replay, poll and list use one local ID and charge through the real ledger trigger", async () => {
    const received: string[] = [];
    const deletions: string[] = [];
    let status = "queued";
    let refuseDelete = false;
    let changedDefaults = false;
    let loseFirstResponse = true;
    let acceptCancellation = false;
    let cancelled = false;
    let completedPolls = 0;
    const simultaneousPolls = Promise.withResolvers<void>();
    const cancelRequests: number[] = [];
    const server = createServer((req, res) => {
      let bodyBytes = 0;
      req.on("data", (chunk: Buffer) => {
        bodyBytes += chunk.length;
      });
      req.on("end", () => {
        res.setHeader("content-type", "application/json");
        if (req.url === `/v1/models/${owner.model}`) {
          res.end(
            JSON.stringify({
              id: owner.model,
              object: "model",
              video: {
                seconds: { min: 1, default: changedDefaults ? 7 : quote.seconds },
                default_size: changedDefaults ? "480x640" : quote.size,
                tiers: [{ name: quote.tier, sizes: [quote.size, "480x640"], max_seconds: 10 }],
              },
            })
          );
          return;
        }
        if (req.url === "/v1/videos/missing" || req.url === "/v1/videos/unavailable") {
          res.statusCode = 404;
          const code = req.url.endsWith("missing") ? "not_found" : "route_not_found";
          res.end(JSON.stringify({ error: { code } }));
          return;
        }
        if (req.url === "/v1/videos/upstream/content?variant=video") {
          res.setHeader("content-type", "video/mp4");
          res.end(Buffer.from([0, 1, 2]));
          return;
        }
        if (req.method === "DELETE") {
          const id = req.url!.split("/").at(-1)!;
          deletions.push(id);
          if (refuseDelete) {
            res.statusCode = 409;
            res.end(JSON.stringify({ error: { code: "video_in_progress" } }));
          } else {
            res.end(JSON.stringify({ id, deleted: true }));
          }
          return;
        }
        const submit = req.method === "POST" && req.url === "/v1/videos";
        const key = String(req.headers["idempotency-key"]);
        if (submit) received.push(key);
        if (submit && loseFirstResponse) {
          loseFirstResponse = false;
          res.statusCode = 502;
          res.end(JSON.stringify({ error: { code: "lost_response" } }));
          return;
        }
        const cancel = req.method === "POST" && req.url === "/v1/videos/cancellable/cancel";
        if (req.method === "POST" && req.url === "/v1/videos/upstream/cancel") {
          cancelRequests.push(bodyBytes);
          res.statusCode = 409;
          res.end(JSON.stringify({ error: { code: "video_not_cancellable" } }));
          return;
        }
        if (cancel || (submit && acceptCancellation) || req.url === "/v1/videos/cancellable") {
          if (cancel) {
            cancelRequests.push(bodyBytes);
            cancelled = true;
          }
          res.end(
            JSON.stringify({
              id: "cancellable",
              object: "video",
              model: owner.model,
              size: quote.size,
              seconds: String(quote.seconds),
              // Native cancellation on POST, downstream hub format on replay.
              status: cancel ? "cancelled" : cancelled ? "failed" : "queued",
              progress: 0,
              error:
                !cancel && cancelled ? { code: "video_cancelled", message: "Cancelled" } : null,
            })
          );
          return;
        }
        const failed = req.url === "/v1/videos/failed";
        if (!submit && !failed && req.url !== "/v1/videos/upstream") res.statusCode = 404;
        const reply = JSON.stringify({
          id: failed ? "failed" : queued.id,
          object: "video",
          model: owner.model,
          size: quote.size,
          seconds: String(quote.seconds),
          status: failed ? "failed" : status,
          progress: failed || status !== "completed" ? 0 : 100,
          error: failed ? { code: "upstream_failure" } : null,
        });
        if (req.method === "GET" && req.url === "/v1/videos/upstream" && status === "completed") {
          if (++completedPolls === 2) simultaneousPolls.resolve();
          void simultaneousPolls.promise.then(() => res.end(reply));
        } else {
          res.end(reply);
        }
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing test port");
      const provider = { ...owner.provider, key: "test", url: `http://127.0.0.1:${address.port}` };
      let actor = owner;
      vi.doMock("@/app/v1/_lib/video/access", () => ({
        authorizeJob: async () => ({ ...actor, provider }),
        checkVideoPrompt: async () => {},
        videoProvider: async () => provider,
      }));
      // The access boundary must resolve to this test's ephemeral HTTP port before import.
      const { handleVideo } = await import("@/app/v1/_lib/video/handler");
      const app = new Hono().all("*", handleVideo);
      const body = JSON.stringify({ model: owner.model, prompt: "test" });
      const headers = {
        "content-length": String(Buffer.byteLength(body)),
        "content-type": "application/json",
        "idempotency-key": "example",
      };
      expect((await app.request("/v1/videos", { method: "POST", body, headers })).status).toBe(502);
      const [id] = received;
      expect(id).toMatch(/^video_[0-9a-f]{32}$/);
      expect(await jobs.findJob(owner, id)).toBeNull();
      // Rotate the rules cache key to make the new defaults immediately visible.
      changedDefaults = true;
      provider.updatedAt = new Date(1);
      const model = await app.request(`/v1/models/${owner.model}`);
      expect(await model.json()).toMatchObject({
        video: { seconds: { default: 7 }, default_size: "480x640" },
      });
      for (const change of [
        {},
        { seconds: quote.seconds },
        { size: quote.size },
        { seconds: 7, size: quote.size },
        { seconds: quote.seconds, size: "480x640" },
      ]) {
        const different = JSON.stringify({ model: owner.model, prompt: "test", ...change });
        const mismatch = await app.request("/v1/videos", {
          method: "POST",
          body: different,
          headers: { ...headers, "content-length": String(Buffer.byteLength(different)) },
        });
        expect(mismatch.status).toBe(409);
        expect(await mismatch.json()).toMatchObject({
          error: {
            code: "idempotency_conflict",
            message: expect.stringContaining("seconds=5 and size=640x480"),
          },
        });
      }
      expect(received).toEqual([id]);
      const explicit = JSON.stringify({
        model: owner.model,
        prompt: "test",
        seconds: quote.seconds,
        size: quote.size,
      });
      for (let i = 0; i < 2; i++) {
        const response = await app.request("/v1/videos", {
          method: "POST",
          body: explicit,
          headers: { ...headers, "content-length": String(Buffer.byteLength(explicit)) },
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          status: "queued",
          id,
          size: quote.size,
          seconds: String(quote.seconds),
        });
      }
      expect((await app.request("/v1/videos", { method: "POST", body, headers })).status).toBe(409);
      expect(received).toEqual([id, id, id]);
      changedDefaults = false;
      provider.updatedAt = new Date(2);
      actor = otherUser;
      expect((await app.request(`/v1/videos/${id}`)).status).toBe(404);
      expect((await app.request(`/v1/videos/${id}/content`)).status).toBe(404);
      expect((await app.request(`/v1/videos/${id}/cancel`, { method: "POST" })).status).toBe(404);
      expect(cancelRequests).toEqual([]);
      expect(await (await app.request("/v1/videos")).json()).toMatchObject({ data: [] });
      actor = owner;
      for (const active of ["queued", "in_progress"]) {
        status = active;
        const refusal = await app.request(`/v1/videos/${id}`, { method: "DELETE" });
        expect(refusal.status).toBe(409);
        expect(deletions).toEqual([]);
        const replay = await app.request("/v1/videos", { method: "POST", body, headers });
        expect(await replay.json()).toMatchObject({ id, status });
        const refused = await app.request(`/v1/videos/${id}/cancel`, { method: "POST" });
        expect(refused.status).toBe(409);
        // Queued reaches the provider; once in progress the local preflight refuses. Both read alike.
        expect(await refused.json()).toMatchObject({
          error: { code: "video_not_cancellable", message: "Only queued videos can be cancelled." },
        });
        expect(cancelRequests).toEqual([0]);
      }
      await expect(
        jobs.reserveJob({ ...owner, key: { ...owner.key, limitTotalUsd: 2.5 } }, "blocked", quote)
      ).rejects.toMatchObject({ status: 429 });
      status = "completed";
      await sql`UPDATE video_jobs SET last_observed_at = now() - interval '3 days'`;
      // The upstream withholds both completion replies until the scheduler and
      // the authorized client have each attempted to settle the same claim.
      const { reconcileVideos } = await import("@/app/v1/_lib/video/reconciler");
      const [, poll] = await Promise.all([
        reconcileVideos(new AbortController().signal),
        app.request(`/v1/videos/${id}`),
      ]);
      expect(completedPolls).toBe(2);
      expect(await jobs.findJob(owner, id)).toMatchObject({ status: "completed" });
      expect(trackCost).toHaveBeenCalledOnce();
      expect(await poll.json()).toMatchObject({ id, status: "completed" });
      const list = await app.request("/v1/videos");
      expect(await list.json()).toMatchObject({
        has_more: false,
        data: [{ id, status: "completed" }],
      });
      expect(
        await sql`
        SELECT j.id, j.upstream_id, l.cost_usd, l.is_success
        FROM video_jobs j JOIN usage_ledger l USING (request_id)`
      ).toEqual([{ id, upstream_id: queued.id, cost_usd: quote.costUsd, is_success: true }]);
      const media = await app.request(`/v1/videos/${id}/content`);
      expect(media.status).toBe(200);
      expect(media.headers.get("content-type")).toBe("video/mp4");
      expect(Array.from(new Uint8Array(await media.arrayBuffer()))).toEqual([0, 1, 2]);
      refuseDelete = true;
      expect((await app.request(`/v1/videos/${id}`, { method: "DELETE" })).status).toBe(409);
      const replay = await app.request("/v1/videos", { method: "POST", body, headers });
      expect(await replay.json()).toMatchObject({ id, status: "completed" });
      refuseDelete = false;
      const deletion = await app.request(`/v1/videos/${id}`, { method: "DELETE" });
      expect(await deletion.json()).toMatchObject({ deleted: true, id });
      expect((await app.request(`/v1/videos/${id}`)).status).toBe(404);
      const failedId = `video_${"f".repeat(32)}`;
      await bind(failedId, owner, "failed");
      const failed = await app.request(`/v1/videos/${failedId}`);
      expect(failed.status).toBe(200);
      expect(await failed.json()).toMatchObject({
        id: failedId,
        status: "failed",
        error: { code: "generation_failed" },
      });
      const failedDeletion = await app.request(`/v1/videos/${failedId}`, { method: "DELETE" });
      expect(await failedDeletion.json()).toMatchObject({ deleted: true, id: failedId });
      acceptCancellation = true;
      const cancelHeaders = { ...headers, "idempotency-key": "cancellable" };
      const cancelBody = { method: "POST", body, headers: cancelHeaders };
      const cancellable = await app.request("/v1/videos", cancelBody);
      expect(cancellable.status).toBe(200);
      const submitted = (await cancellable.json()) as { id: string };
      const cancelledVideo = {
        id: submitted.id,
        status: "failed",
        object: "video",
        error: { code: "video_cancelled" },
      };
      for (let attempt = 0; attempt < 2; attempt++) {
        const result = await app.request(`/v1/videos/${submitted.id}/cancel`, { method: "POST" });
        expect(result.status).toBe(200);
        expect(await result.json()).toMatchObject(cancelledVideo);
      }
      expect(cancelRequests.length).toBeGreaterThan(1);
      expect(cancelRequests.every((bytes) => bytes === 0)).toBe(true);
      expect(await (await app.request("/v1/videos")).json()).toMatchObject({
        data: [cancelledVideo],
      });
      expect(await (await app.request("/v1/videos", cancelBody)).json()).toMatchObject(
        cancelledVideo
      );
      expect(await jobs.pendingJobs(8)).toEqual([]);
      await bind("missing");
      await bind("unavailable");
      await sql`UPDATE video_jobs SET last_observed_at = now() - interval '3 days'`;
      await reconcileVideos(new AbortController().signal);
      expect(await jobs.findJob(owner, "missing")).toBeNull();
      expect(await jobs.findJob(owner, "unavailable")).toMatchObject({ status: "queued" });
      expect(await sql`SELECT cost_usd FROM usage_ledger`).toEqual([{ cost_usd: quote.costUsd }]);
      expect(trackCost).toHaveBeenCalledOnce();
    } finally {
      vi.doUnmock("@/app/v1/_lib/video/access");
      server.closeAllConnections();
      server.close();
    }
  });

  describe("songs", () => {
    const singer = { ...owner, kind: "music", model: "test-music" } as VideoActor;
    const songQuote: VideoQuote = {
      seconds: 360,
      size: "flac",
      tier: "music",
      costUsd: "0.720000000000000",
      costMultiplier: 1,
      groupCostMultiplier: 1,
    };

    async function bindSong(id: string, actor = singer, admission = songQuote) {
      const reservation = await jobs.reserveJob(actor, id, admission);
      await jobs.updateJob(reservation, { ...queued, id: `up-${id}` });
      await jobs.releaseSubmission(reservation);
      return (await jobs.findJob(actor, id))!;
    }

    test("holds a song at its cap and bills the seconds it delivered, once", async () => {
      const song = await bindSong("song");
      expect(song).toMatchObject({
        kind: "music",
        seconds: 360,
        size: "flac",
        costUsd: "0.720000000000000",
      });
      const done = { ...completed, id: "up-song" };
      await expect(jobs.updateJob(song, done)).rejects.toThrow("delivered seconds");
      const results = await Promise.all(
        Array.from({ length: 4 }, () => jobs.updateJob(song, { ...done, deliveredSeconds: 187.5 }))
      );
      expect(results.map((result) => result.costUsd)).toEqual(Array(4).fill("0.375000000000000"));
      expect(results[0].deliveredSeconds).toBe(187.5);
      expect(trackCost).toHaveBeenCalledOnce();
      expect(trackCost.mock.calls[0][3]).toBe(0.375);
      expect(
        await sql`
          SELECT j.cost_usd AS held, j.delivered_seconds, l.cost_usd, l.endpoint
          FROM video_jobs j JOIN usage_ledger l USING (request_id)`
      ).toEqual([
        {
          held: "0.375000000000000",
          delivered_seconds: "187.50000000",
          cost_usd: "0.375000000000000",
          endpoint: "/v1/music",
        },
      ]);
      expect(await jobs.findJob(singer, "song")).toMatchObject({ deliveredSeconds: 187.5 });
    });

    test("rounds a delivered fraction down, never billing above the hold", async () => {
      const song = await bindSong("third", singer, {
        ...songQuote,
        seconds: 30,
        costUsd: "1.000000000000000",
      });
      const done = await jobs.updateJob(song, {
        ...completed,
        id: "up-third",
        deliveredSeconds: 10,
      });
      expect(done.costUsd).toBe("0.333333333333333");
    });

    test("shares the owner's spend with videos but keeps queues and IDs apart", async () => {
      const limit = { ...owner.key, limitTotalUsd: 3 };
      const video = { ...owner, key: limit };
      const song = { ...singer, key: limit };
      await bind("film", video, "up-film");
      await expect(jobs.reserveJob(song, "over", songQuote)).rejects.toMatchObject({
        status: 429,
        code: "music_quota_exceeded",
      });
      await sql`UPDATE video_jobs SET status = 'failed', completed_at = now()`;
      expect(await jobs.reserveJob(song, "under", songQuote)).toMatchObject({ kind: "music" });

      await sql`TRUNCATE video_jobs`;
      for (let i = 0; i < 4; i++) await bind(`clip-${i}`, owner, `up-clip-${i}`);
      // Four outstanding videos do not fill the song queue, and the reverse.
      for (let i = 0; i < 4; i++) await bindSong(`tune-${i}`);
      await expect(jobs.reserveJob(singer, "tune-4", songQuote)).rejects.toMatchObject({
        status: 429,
        message: "Too many outstanding songs.",
      });
      expect(await jobs.findJob(singer, "clip-0")).toBeNull();
      expect(await jobs.findJob(owner, "tune-0")).toBeNull();
      await expect(
        jobs.reserveJob(singer, "clip-0", {
          seconds: 360,
          size: "flac",
          quote: async () => songQuote,
        })
      ).rejects.toMatchObject({ status: 409, code: "idempotency_conflict" });
      await expect(
        jobs.reserveJob(singer, "tune-0", {
          seconds: 360,
          size: "wav",
          quote: async () => songQuote,
        })
      ).rejects.toMatchObject({
        status: 409,
        message: expect.stringContaining("max_seconds=360 and output_format=flac"),
      });
    });

    test("requires delivered seconds on completed songs and nowhere else", async () => {
      await bind("film", owner, "up-film");
      await expect(sql`UPDATE video_jobs SET delivered_seconds = 1`).rejects.toThrow(
        "video_jobs_delivery"
      );
      await expect(sql`UPDATE video_jobs SET kind = 'audio'`).rejects.toThrow("video_jobs_kind");
      await bindSong("tune");
      await expect(
        sql`UPDATE video_jobs SET status = 'completed', request_id = 1 WHERE kind = 'music'`
      ).rejects.toThrow("video_jobs_delivery");
    });
  });
});

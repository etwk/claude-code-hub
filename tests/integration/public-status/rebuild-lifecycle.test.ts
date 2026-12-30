import { randomUUID } from "node:crypto";
import Redis from "ioredis";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  listPublicStatusHints,
  PUBLIC_STATUS_PENDING_HINTS_KEY,
  readPublicStatusHint,
} from "@/lib/public-status/pending-hints";
import { schedulePublicStatusRebuild } from "@/lib/public-status/rebuild-hints";
import {
  buildPublicStatusManifestKey,
  buildPublicStatusRebuildHintKey,
} from "@/lib/public-status/redis-contract";
import {
  getPublicStatusRebuildSchedulerStatus,
  startPublicStatusRebuildScheduler,
  stopPublicStatusRebuildScheduler,
} from "@/lib/public-status/scheduler";

const mocks = vi.hoisted(() => ({
  redis: null as Redis | null,
  config: vi.fn(),
  rebuild: vi.fn(),
}));
vi.mock("@/lib/redis", () => ({ getRedisClient: () => mocks.redis }));
vi.mock("@/lib/public-status/config-snapshot", () => ({
  readCurrentInternalPublicStatusConfigSnapshot: mocks.config,
}));
vi.mock("@/lib/public-status/rebuild-worker", () => ({
  rebuildPublicStatusProjection: mocks.rebuild,
}));

const LOCK_KEY = "locks:public-status-rebuild-scheduler";
const defaults = { intervalMinutes: 5, rangeHours: 24 };
const wider = { intervalMinutes: 15, rangeHours: 168 };
const defaultHintKey = buildPublicStatusRebuildHintKey(defaults);
const widerHintKey = buildPublicStatusRebuildHintKey(wider);
const manifestKey = buildPublicStatusManifestKey({ configVersion: "current", ...defaults });
const config = {
  configVersion: "cfg-1",
  defaultIntervalMinutes: defaults.intervalMinutes,
  defaultRangeHours: defaults.rangeHours,
  groups: [{ slug: "example" }],
};
const updated = { status: "updated", sourceGeneration: "computed" };

async function waitForCycle() {
  await vi.waitFor(() => expect(getPublicStatusRebuildSchedulerStatus().running).toBe(false));
}

async function runCycle() {
  startPublicStatusRebuildScheduler();
  await waitForCycle();
  await stopPublicStatusRebuildScheduler();
}

const redisUrl = process.env.REDIS_URL;
describe.skipIf(!redisUrl)("public-status rebuild lifecycle in Redis", () => {
  let redis: Redis;

  beforeAll(async () => {
    redis = new Redis(redisUrl!, {
      keyPrefix: `it-status-hints-${randomUUID()}:`,
      lazyConnect: true,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 1,
    });
    await redis.connect();
    mocks.redis = redis;
  });

  beforeEach(() => {
    mocks.config.mockReset().mockResolvedValue(config);
    mocks.rebuild.mockReset().mockResolvedValue(updated);
  });

  afterEach(async () => {
    await stopPublicStatusRebuildScheduler();
    await redis.del(
      LOCK_KEY,
      defaultHintKey,
      widerHintKey,
      PUBLIC_STATUS_PENDING_HINTS_KEY,
      manifestKey
    );
  });

  afterAll(() => {
    redis?.disconnect();
  });

  it("does no default work for an empty config and leaves hinted work pending if disabled", async () => {
    mocks.config.mockResolvedValue({ ...config, groups: [] });
    await runCycle();
    expect(mocks.rebuild).not.toHaveBeenCalled();

    mocks.rebuild.mockResolvedValue({ status: "disabled", reason: "no-configured-groups" });
    await schedulePublicStatusRebuild({ ...wider, reason: "config-updated" });
    await runCycle();
    expect(mocks.rebuild).toHaveBeenCalledExactlyOnceWith({ ...wider, redis });
    expect(await listPublicStatusHints(redis)).toEqual([{ ...wider, hintKey: widerHintKey }]);
  });

  it("skips a fresh default and deduplicates a stale default with an indexed hint and its shadow", async () => {
    await redis.set(
      manifestKey,
      JSON.stringify({
        configVersion: config.configVersion,
        freshUntil: new Date(Date.now() + 60_000).toISOString(),
      })
    );
    await runCycle();
    expect(mocks.rebuild).not.toHaveBeenCalled();

    await redis.set(
      manifestKey,
      JSON.stringify({
        configVersion: config.configVersion,
        freshUntil: new Date(Date.now() - 60_000).toISOString(),
      })
    );
    await schedulePublicStatusRebuild({ ...defaults, reason: "stale-generation" });
    await runCycle();
    expect(mocks.rebuild).toHaveBeenCalledExactlyOnceWith({ ...defaults, redis });
    expect(await listPublicStatusHints(redis)).toEqual([]);
  });

  it("preserves dedup expiry and survives legacy scheduler deletion of the shadow", async () => {
    const first = await schedulePublicStatusRebuild({ ...wider, reason: "widened-range" });
    expect(first).toEqual({ accepted: true, rebuildState: "rebuilding", key: widerHintKey });
    const observed = await readPublicStatusHint(redis, widerHintKey);
    expect(JSON.parse(observed!.legacy!)).toMatchObject({ ...wider, reason: "widened-range" });
    const ttl = await redis.pttl(widerHintKey);
    expect(ttl).toBeGreaterThan(0);
    expect(ttl).toBeLessThanOrEqual(300_000);
    const legacyDeadline = await redis.pexpiretime(widerHintKey);

    await schedulePublicStatusRebuild({ ...wider, reason: "another-request" });
    const duplicate = await readPublicStatusHint(redis, widerHintKey);
    expect(duplicate?.indexed).not.toBe(observed?.indexed);
    expect(duplicate?.indexed?.split(":")[0]).toBe(observed?.indexed?.split(":")[0]);
    expect(await redis.pexpiretime(widerHintKey)).toBe(legacyDeadline);
    await redis.del(widerHintKey); // a previous-version leader only knows the shadow
    expect(await listPublicStatusHints(redis)).toEqual([{ ...wider, hintKey: widerHintKey }]);
  });

  it("handles legacy writers during rolling upgrade and ignores expired hints", async () => {
    await runCycle();
    mocks.rebuild.mockClear();
    await redis.set(widerHintKey, '{"reason":"old writer"}', "EX", 300);
    await redis.set(defaultHintKey, '{"reason":"expired old writer"}', "EX", 300);
    await redis.pexpireat(defaultHintKey, 1);
    await redis.hset(PUBLIC_STATUS_PENDING_HINTS_KEY, defaultHintKey, "1:expired-revision");
    await redis.set(
      manifestKey,
      JSON.stringify({
        configVersion: config.configVersion,
        freshUntil: new Date(Date.now() + 60_000).toISOString(),
      })
    );

    await runCycle();
    expect(mocks.rebuild).toHaveBeenCalledExactlyOnceWith({ ...wider, redis });
    expect(await redis.get(widerHintKey)).toBeNull();
    expect(await redis.hlen(PUBLIC_STATUS_PENDING_HINTS_KEY)).toBe(0);
  });

  it("retries a concurrent revision and defers newly listed targets to the next cycle", async () => {
    await schedulePublicStatusRebuild({ ...defaults, reason: "cold-start" });
    mocks.rebuild.mockImplementationOnce(async () => {
      await Promise.all([
        schedulePublicStatusRebuild({ ...defaults, reason: "config-updated" }),
        schedulePublicStatusRebuild({ ...wider, reason: "widened-range" }),
      ]);
      await redis.set(
        manifestKey,
        JSON.stringify({
          configVersion: config.configVersion,
          freshUntil: new Date(Date.now() + 60_000).toISOString(),
        })
      );
      return updated;
    });
    await runCycle();
    expect(mocks.rebuild).toHaveBeenCalledExactlyOnceWith({ ...defaults, redis });
    expect(await redis.get(defaultHintKey)).not.toBeNull();

    mocks.rebuild.mockClear();
    await runCycle();
    expect(mocks.rebuild).toHaveBeenNthCalledWith(1, { ...defaults, redis });
    expect(mocks.rebuild).toHaveBeenNthCalledWith(2, { ...wider, redis });
    expect(await listPublicStatusHints(redis)).toEqual([]);
  });

  it("does not acknowledge a replacement legacy hint written during its rebuild", async () => {
    await redis.set(defaultHintKey, '{"reason":"old writer, first request"}', "EX", 300);
    const replacement = '{"reason":"old writer, replacement after expiry"}';
    mocks.rebuild.mockImplementationOnce(async () => {
      await redis.pexpireat(defaultHintKey, 1);
      await redis.set(defaultHintKey, replacement, "EX", 300);
      return updated;
    });
    await runCycle();
    expect(await redis.get(defaultHintKey)).toBe(replacement);
    await runCycle();
    expect(await redis.get(defaultHintKey)).toBeNull();
  });

  it("does not rebuild a hint that expires while an earlier target is running", async () => {
    await redis.set(widerHintKey, '{"reason":"legacy hint"}', "EX", 300);
    mocks.rebuild.mockImplementationOnce(async () => {
      await redis.pexpireat(widerHintKey, 1);
      return updated;
    });
    await runCycle();
    expect(mocks.rebuild).toHaveBeenCalledExactlyOnceWith({ ...defaults, redis });
  });

  it("retains failed and skipped rebuilds across leadership handoff", async () => {
    await schedulePublicStatusRebuild({ ...defaults, reason: "cold-start" });
    mocks.rebuild
      .mockRejectedValueOnce(new Error("rebuild failed"))
      .mockResolvedValueOnce({ status: "skipped", reason: "distributed-lock-held" });
    await runCycle();
    expect(await readPublicStatusHint(redis, defaultHintKey)).not.toBeNull();
    await runCycle();
    expect(await readPublicStatusHint(redis, defaultHintKey)).not.toBeNull();

    // Lose the lease after starting a successful rebuild, before keepalive can notice.
    mocks.rebuild.mockImplementationOnce(async () => {
      await redis.set(LOCK_KEY, "replacement-owner", "PX", 30_000);
      return updated;
    });
    await runCycle();
    expect(await readPublicStatusHint(redis, defaultHintKey)).not.toBeNull();
    expect(await redis.get(LOCK_KEY)).toBe("replacement-owner");

    await redis.del(LOCK_KEY);
    await runCycle();
    expect(await listPublicStatusHints(redis)).toEqual([]);
  });
});

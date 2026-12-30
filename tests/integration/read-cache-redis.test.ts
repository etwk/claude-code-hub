import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import Redis from "ioredis";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { getRedisClient } from "@/lib/redis/client";

vi.mock("@/lib/redis/client", () => ({ getRedisClient: vi.fn() }));

const redisUrl = process.env.REDIS_URL;

describe.skipIf(!redisUrl)("Redis read-cache leases", () => {
  let redis: Redis;
  const touched = new Set<string>();

  function keys() {
    const name = `it-read-cache:${randomUUID()}`;
    const key = `${name}:data`;
    const scope = `${name}:scope`;
    const lock = `${key}:lock`;
    touched.add(key);
    touched.add(lock);
    touched.add(`cch:read-cache:stamp:${key}`);
    touched.add(`cch:read-cache:generation:${name}`);
    touched.add(`cch:read-cache:generation:${scope}`);
    return { name, key, scope, lock };
  }

  async function worker(name: string) {
    // Separate module instances model workers with independent local pending maps.
    vi.resetModules();
    const { createRedisReadCache } = await import("@/lib/redis/read-cache");
    return createRedisReadCache<string>({ name, ttlSeconds: 10, lockSeconds: 5 });
  }

  beforeAll(async () => {
    redis = new Redis(redisUrl!, { lazyConnect: true, enableOfflineQueue: false });
    await redis.connect();
  });

  afterEach(async () => {
    if (touched.size > 0) await redis.del(...touched);
    touched.clear();
  });

  afterAll(() => redis?.disconnect());

  it("serves 30 concurrent reads across three workers with one slow DB load", async () => {
    vi.mocked(getRedisClient).mockReturnValue(redis);
    const { name, key, lock } = keys();
    const workers = [await worker(name), await worker(name), await worker(name)];
    const db = Promise.withResolvers<string>();
    const load = vi.fn().mockReturnValue(db.promise);
    const reads = Promise.all(
      workers.flatMap((cache) => Array.from({ length: 10 }, () => cache.get(key, load)))
    );
    await vi.waitFor(() => expect(load).toHaveBeenCalledTimes(1));
    // Wait well past the old 100ms cold-miss fallback, but below the lease TTL.
    await sleep(350);
    expect(load).toHaveBeenCalledTimes(1);
    db.resolve("slow result");

    await expect(reads).resolves.toEqual(Array(30).fill("slow result"));
    expect(load).toHaveBeenCalledTimes(1);
    expect(await redis.get(key)).toBe(JSON.stringify("slow result"));
    expect(await redis.ttl(key)).toBeGreaterThanOrEqual(9);
    expect(await redis.get(lock)).toBeNull();
  });

  it.each(["success", "error"])(
    "fences an expired owner on late %s after handoff",
    async (outcome) => {
      vi.mocked(getRedisClient).mockReturnValue(redis);
      const { name, key, lock } = keys();
      const oldWorker = await worker(name);
      const nextWorker = await worker(name);
      const oldLoad = Promise.withResolvers<string>();
      const nextLoad = Promise.withResolvers<string>();
      const oldDB = vi.fn().mockReturnValue(oldLoad.promise);
      const nextDB = vi.fn().mockReturnValue(nextLoad.promise);
      const oldResult = Promise.allSettled([oldWorker.get(key, oldDB)]);
      await vi.waitFor(() => expect(oldDB).toHaveBeenCalledTimes(1));
      const oldOwner = await redis.get(lock);
      expect(oldOwner).toBeTruthy();

      // Simulate lease expiry while the database is still executing.
      await redis.pexpire(lock, 1);
      const pending = nextWorker.get(key, nextDB);
      await vi.waitFor(() => expect(nextDB).toHaveBeenCalledTimes(1));
      const nextOwner = await redis.get(lock);
      expect(nextOwner).toBeTruthy();
      expect(nextOwner).not.toBe(oldOwner);

      if (outcome === "success") oldLoad.resolve("late value");
      else oldLoad.reject(new Error("late DB failure"));
      expect((await oldResult)[0]?.status).toBe(outcome === "success" ? "fulfilled" : "rejected");
      expect(await redis.get(lock)).toBe(nextOwner);
      expect(await redis.get(key)).toBeNull();

      nextLoad.resolve("new value");
      await expect(pending).resolves.toBe("new value");
      expect(await redis.get(key)).toBe(JSON.stringify("new value"));
    }
  );

  it("invalidates an in-flight remote miss even when the owner still holds the lease", async () => {
    vi.mocked(getRedisClient).mockReturnValue(redis);
    const { name, key, scope } = keys();
    const oldWorker = await worker(name);
    const invalidator = await worker(name);
    const oldLoad = Promise.withResolvers<string>();
    const oldDB = vi.fn().mockReturnValue(oldLoad.promise);
    const stale = oldWorker.get(key, oldDB, [scope]);
    await vi.waitFor(() => expect(oldDB).toHaveBeenCalledTimes(1));
    await invalidator.invalidate([scope]);
    oldLoad.resolve("stale snapshot");
    await expect(stale).resolves.toBe("stale snapshot");
    expect(await redis.get(key)).toBeNull(); // Owner alone is insufficient to publish.

    const load = vi.fn().mockResolvedValueOnce("fresh").mockResolvedValueOnce("new generation");
    await expect(invalidator.get(key, load, [scope])).resolves.toBe("fresh");
    await expect(oldWorker.get(key, load, [scope])).resolves.toBe("fresh");
    await invalidator.invalidate();
    await expect(oldWorker.get(key, load, [scope])).resolves.toBe("new generation");
    expect(load).toHaveBeenCalledTimes(2);
  });

  it("takes over an invalidated live lease immediately and preserves the replacement", async () => {
    vi.mocked(getRedisClient).mockReturnValue(redis);
    const { name, key, scope } = keys();
    const oldWorker = await worker(name);
    const nextWorker = await worker(name);
    const oldLoad = Promise.withResolvers<string>();
    const oldDB = vi.fn().mockReturnValue(oldLoad.promise);
    const stale = oldWorker.get(key, oldDB, [scope]);
    await vi.waitFor(() => expect(oldDB).toHaveBeenCalledTimes(1));
    await nextWorker.invalidate([scope]);

    await expect(nextWorker.get(key, async () => "replacement", [scope])).resolves.toBe(
      "replacement"
    );
    oldLoad.resolve("stale");
    await expect(stale).resolves.toBe("stale");
    expect(await redis.get(key)).toBe(JSON.stringify("replacement"));
  }, 2_500);
});

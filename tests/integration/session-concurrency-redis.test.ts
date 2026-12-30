import { randomUUID } from "node:crypto";
import Redis from "ioredis";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildRedisOptionsForUrl } from "@/lib/redis/client";
import { SessionTracker } from "@/lib/session-tracker";

let redis: Redis;
vi.mock("@/lib/redis", () => ({ getRedisClient: () => redis }));

const redisUrl = process.env.REDIS_URL;

function testSession() {
  const id = `it-concurrent-count-${randomUUID()}`;
  const legacy = `session:${id}:concurrent_count`;
  const observed = `observed_session:${id}:concurrent_count`;
  return { id, legacy, observed };
}

describe.skipIf(!redisUrl)("Redis concurrent session counters", () => {
  beforeAll(async () => {
    redis = new Redis(redisUrl!, {
      ...buildRedisOptionsForUrl(redisUrl!).options,
      lazyConnect: true,
    });
    await redis.connect();
  });

  afterAll(() => redis?.disconnect());

  it("keeps numeric keys and refreshes the 600-second TTL with one command per counter and transition", async () => {
    const { id, legacy, observed } = testSession();
    const monitor = await redis.monitor();
    const counterCommands: string[] = [];
    monitor.on("monitor", (_time, args, source) => {
      if (source === "lua" || (!args.includes(legacy) && !args.includes(observed))) return;
      if (["get", "pttl", "ttl", "exists", "expire"].includes(args[0])) return;
      counterCommands.push(args[0]);
    });
    try {
      const first = await SessionTracker.acquireConcurrentCounts(id, id);
      expect(first).toBeDefined();
      expect(await Promise.all([redis.get(legacy), redis.get(observed)])).toEqual(["1", "1"]);
      for (const key of [legacy, observed]) {
        expect(await redis.ttl(key)).toBeGreaterThanOrEqual(599);
        expect(await redis.ttl(key)).toBeLessThanOrEqual(600);
        await redis.expire(key, 500);
      }

      const second = await SessionTracker.acquireConcurrentCounts(id, id);
      expect(second).toBeDefined();
      expect(await Promise.all([redis.get(legacy), redis.get(observed)])).toEqual(["2", "2"]);
      for (const key of [legacy, observed])
        expect(await redis.ttl(key)).toBeGreaterThanOrEqual(599);

      const beforeRelease = await redis.pttl(legacy);
      await Promise.all([first!(), first!()]);
      expect(await Promise.all([redis.get(legacy), redis.get(observed)])).toEqual(["1", "1"]);
      expect(await redis.pttl(legacy)).toBeLessThanOrEqual(beforeRelease);
      await second!();
      expect(await redis.exists(legacy, observed)).toBe(0);
      expect(await redis.exists(`${legacy}:generation`, `${observed}:generation`)).toBe(0);
      await vi.waitFor(() => expect(counterCommands).toEqual(Array(8).fill("eval")));
    } finally {
      monitor.disconnect();
      await redis.del(legacy, observed, `${legacy}:generation`, `${observed}:generation`);
    }
  });

  it("leaves missing keys absent and never releases a newer owner after expiry", async () => {
    const { id, legacy, observed } = testSession();
    const expiring = await SessionTracker.acquireConcurrentCounts(id, id);
    expect(expiring).toBeDefined();
    try {
      await Promise.all([redis.pexpire(legacy, 10), redis.pexpire(observed, 10)]);
      await vi.waitFor(async () => expect(await redis.exists(legacy, observed)).toBe(0));

      // Leave observed absent but recreate legacy while its old generation marker
      // could still be present (e.g. admin deletion or maxmemory eviction).
      const current = await SessionTracker.acquireConcurrentCounts(id, null);
      expect(current).toBeDefined();
      await expiring!();
      expect(await redis.get(legacy)).toBe("1");
      expect(await redis.exists(observed)).toBe(0);
      await current!();
      expect(await redis.exists(legacy)).toBe(0);
    } finally {
      await redis.del(legacy, observed, `${legacy}:generation`, `${observed}:generation`);
    }
  });

  it("releases a successful counter even if the other script fails", async () => {
    const { id, legacy, observed } = testSession();
    try {
      await redis.sadd(observed, "wrong-type");
      const release = await SessionTracker.acquireConcurrentCounts(id, id);
      expect(release).toBeDefined();
      expect(await redis.get(legacy)).toBe("1");
      await release!();
      expect(await redis.exists(legacy)).toBe(0);
      expect(await redis.smembers(observed)).toEqual(["wrong-type"]);
      expect(await redis.exists(`${observed}:generation`)).toBe(0);
    } finally {
      await redis.del(legacy, observed, `${legacy}:generation`, `${observed}:generation`);
    }
  });
});

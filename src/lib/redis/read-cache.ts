import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import { logger } from "@/lib/logger";
import { getRedisClient } from "./client";

// Keep invalidation markers longer than any payload or lease in a cache family.
const GENERATION_TTL_SECONDS = 300;
const MAX_BACKOFF_MS = 250;
const REDIS_TIMEOUT_MS = 1_000;

const GENERATIONS = `
local function generation(first)
  local parts = {}
  for i = first, #KEYS do
    parts[#parts + 1] = redis.call('GET', KEYS[i]) or ''
  end
  return table.concat(parts, '|') .. '|'
end
`;

// Read/recheck and acquire in one round trip. A lease from an invalidated generation
// doesn't block fresh loads. Only the exact owner token can publish or release.
const PROBE = `${GENERATIONS}
local current = generation(4)
local value = redis.call('GET', KEYS[1])
if value then
  local stamp = redis.call('GET', KEYS[2])
  if stamp == current or (not stamp and current == string.rep('|', #KEYS - 3)) then
    return {'hit', value}
  end
end
local lease = redis.call('GET', KEYS[3])
if lease and string.sub(lease, 1, #current) == current then
  return {'wait', ''}
end
local token = current .. ARGV[1]
redis.call('SET', KEYS[3], token, 'EX', ARGV[2])
return {'owner', token}
`;

const PUBLISH = `${GENERATIONS}
local lease = redis.call('GET', KEYS[3])
if lease ~= ARGV[1] then
  return 0
end
local current = generation(4)
if string.sub(lease, 1, #current) == current then
  redis.call('SET', KEYS[1], ARGV[3], 'EX', ARGV[2])
  redis.call('SET', KEYS[2], current, 'EX', ARGV[2])
end
redis.call('DEL', KEYS[3])
return 1
`;

const RELEASE = `
if redis.call('GET', KEYS[1]) == ARGV[1] then
  return redis.call('DEL', KEYS[1])
end
return 0
`;

const INVALIDATE = `
for i = 1, #KEYS do
  redis.call('SET', KEYS[i], ARGV[1], 'EX', ARGV[2])
end
return #KEYS
`;

function generationKey(scope: string): string {
  return `cch:read-cache:generation:${scope}`;
}

type Probe = ["hit" | "wait" | "owner", string];

// Shared across instances in this worker so one family invalidation also detaches
// related in-flight reads owned by a different instance (e.g. leaderboard summary).
const detachByScope = new Map<string, Set<() => void>>();
const invalidating = new Map<string, Promise<void>>();

function within<T>(work: Promise<T>, ms = REDIS_TIMEOUT_MS): Promise<T> {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(
    () => timeout.reject(new Error("Redis read-cache command timed out")),
    ms
  );
  return Promise.race([work, timeout.promise]).finally(() => clearTimeout(timer));
}

/** A short-lived JSON read cache. Create once per loader/key family, not per request. */
export function createRedisReadCache<T>({
  name,
  ttlSeconds,
  lockSeconds,
}: {
  name: string;
  ttlSeconds: number;
  lockSeconds: number;
}) {
  const pending = new Map<string, Promise<T>>();

  async function read(
    cacheKey: string,
    load: () => Promise<T>,
    scopes: readonly string[],
    isDetached: () => boolean
  ): Promise<T> {
    // Do not sample Redis before a same-worker invalidation has applied its fence.
    const barriers = scopes.flatMap((scope) => invalidating.get(scope) ?? []);
    if (barriers.length > 0) await Promise.all(barriers);
    const redis = getRedisClient();
    if (!redis || isDetached()) return load();

    const lockKey = `${cacheKey}:lock`;
    const keys = [
      cacheKey,
      `cch:read-cache:stamp:${cacheKey}`,
      lockKey,
      ...scopes.map(generationKey),
    ];
    const owner = randomUUID();
    let lease: string | undefined;
    try {
      // Wait one full lease plus transport slack, so an abandoned lease can hand off.
      const deadline = performance.now() + lockSeconds * 1_000 + REDIS_TIMEOUT_MS;
      let backoff = 25;
      while (!isDetached()) {
        const remaining = deadline - performance.now();
        if (remaining <= 0) break;
        const [state, value] = (await within(
          redis.eval(PROBE, keys.length, ...keys, owner, lockSeconds),
          Math.min(remaining, REDIS_TIMEOUT_MS)
        )) as Probe;
        if (state === "hit") return JSON.parse(value) as T;
        if (state === "owner") {
          lease = value;
          break;
        }
        const delay = Math.min(backoff, deadline - performance.now());
        if (delay <= 0) break;
        const pause = Promise.withResolvers<void>();
        setTimeout(pause.resolve, delay);
        await pause.promise;
        backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
      }
    } catch (error) {
      logger.warn(`[${name}] Cache probe failed, falling back to DB`, { cacheKey, error });
    }

    // Keep DB failures out of Redis error handlers: all local waiters receive the
    // same rejection and the next request can retry. Unowned results are never cached.
    try {
      const result = await load();
      if (lease && !isDetached()) {
        try {
          await within(
            redis.eval(PUBLISH, keys.length, ...keys, lease, ttlSeconds, JSON.stringify(result))
          );
          lease = undefined; // PUBLISH also releases if still the owner.
        } catch (error) {
          logger.warn(`[${name}] Cache write failed`, { cacheKey, error });
        }
      }
      return result;
    } finally {
      if (lease) {
        try {
          await within(redis.eval(RELEASE, 1, lockKey, lease));
        } catch (error) {
          logger.warn(`[${name}] Cache lease release failed`, { cacheKey, error });
        }
      }
    }
  }

  return {
    /** `scopes` is the stable ordered list of additional fences for this key. */
    get(cacheKey: string, load: () => Promise<T>, scopes: readonly string[] = []): Promise<T> {
      const previous = pending.get(cacheKey);
      if (previous) return previous;
      const fences = [name, ...scopes];
      let detached = false;
      const detach = () => {
        detached = true;
        if (pending.get(cacheKey) === flight) pending.delete(cacheKey);
      };
      const flight = Promise.resolve()
        .then(() => read(cacheKey, load, fences, () => detached))
        .finally(() => {
          detach();
          for (const fence of fences) {
            const group = detachByScope.get(fence);
            group?.delete(detach);
            if (group?.size === 0) detachByScope.delete(fence);
          }
        });
      pending.set(cacheKey, flight);
      for (const fence of fences) {
        let group = detachByScope.get(fence);
        if (!group) detachByScope.set(fence, (group = new Set()));
        group.add(detach);
      }
      return flight;
    },

    /** Invalidate the family (default) or only the specified scopes. Old payloads expire normally. */
    async invalidate(
      scopes: readonly string[] = [name],
      cleanup?: (redis: Redis) => Promise<void>
    ) {
      for (const scope of scopes) {
        detachByScope.get(scope)?.forEach((detach) => detach());
        detachByScope.delete(scope);
      }
      const redis = getRedisClient();
      if (!redis) return;
      const marker = randomUUID();
      const keys = scopes.map(generationKey);
      const barrier = (async () => {
        try {
          await within(
            redis.eval(INVALIDATE, keys.length, ...keys, marker, GENERATION_TTL_SECONDS)
          );
        } catch (error) {
          logger.warn(`[${name}] Cache invalidation failed`, { scopes, error });
        }
      })();
      for (const scope of scopes) invalidating.set(scope, barrier);
      await barrier;
      for (const scope of scopes) {
        if (invalidating.get(scope) === barrier) invalidating.delete(scope);
      }
      try {
        await cleanup?.(redis);
      } catch (error) {
        logger.warn(`[${name}] Legacy cache cleanup failed`, { scopes, error });
      }
    },
  };
}

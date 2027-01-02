import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { getEnvConfig } from "@/lib/config/env.schema";
import { logger } from "@/lib/logger";
import { getRedisClient } from "@/lib/redis/client";
import { LocalCapacityError } from "./governor";
import { attachRequestMemory } from "./request-lifetime";

const LARGE_BODY_BYTES = 1024 * 1024;
const LEASE_TTL_MS = 60_000;
const RENEW_INTERVAL_MS = 15_000;
const RENEW_RETRY_MS = 5_000;

// A response can reach the client before its last consumer and Redis release finish.
// Bound parked bodies across all keys, including on a worker without global admission.
const MAX_WAITING_BYTES = 32 * 1024 ** 2;
const waitKey = Symbol.for("cch.largeBodyWaiting");
const waitState = globalThis as typeof globalThis & { [waitKey]?: { bytes: number } };
const waiting = (waitState[waitKey] ??= { bytes: 0 });

// One sorted set per authenticated key: expiry in the score and bytes in each unique
// member. Only acquisition sums members, and each live member accounts for >= 1 MiB.
// Redis TIME keeps admission and expiry on the same clock across workers.
const MUTATE_LEASE = `
local key = KEYS[1]
local action, member, ttl = ARGV[1], ARGV[2], tonumber(ARGV[3])
if action == 'release' then
  return redis.call('ZREM', key, member)
end
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
redis.call('ZREMRANGEBYSCORE', key, '-inf', now)
if action == 'renew' then
  if not redis.call('ZSCORE', key, member) then return 0 end
else
  local remaining = tonumber(ARGV[4])
  local requested = tonumber(ARGV[5])
  for _, held in ipairs(redis.call('ZRANGE', key, 0, -1)) do
    remaining = remaining - tonumber(string.match(held, '^%d+'))
    if remaining < requested then return 0 end
  end
  if remaining < requested then return 0 end
end
redis.call('ZADD', key, now + ttl, member)
redis.call('PEXPIRE', key, ttl)
return 1
`;

const localLedgerKey = Symbol.for("cch.largeBodyKeyLedger");
const globals = globalThis as typeof globalThis & { [localLedgerKey]?: Map<number, number> };

function acquireLocally(keyId: number, bytes: number, limit: number): () => void {
  // The supported multicore launcher already requires Redis. Never silently split a
  // coordinated deployment into independent per-worker allowances.
  if (process.env.CCH_MEMORY_COORDINATED === "1") throw new LocalCapacityError();
  const ledger = (globals[localLedgerKey] ??= new Map());
  const held = ledger.get(keyId) ?? 0;
  if (bytes > limit - held) throw new LocalCapacityError();
  ledger.set(keyId, held + bytes);
  return () => {
    const remaining = ledger.get(keyId)! - bytes;
    if (remaining === 0) ledger.delete(keyId);
    else ledger.set(keyId, remaining);
  };
}

async function untilAborted<T>(command: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return command;
  const { promise: aborted, reject } = Promise.withResolvers<never>();
  const onAbort = () => reject(signal.reason);
  if (signal.aborted) onAbort();
  else signal.addEventListener("abort", onAbort, { once: true });
  try {
    return await Promise.race([command, aborted]);
  } finally {
    signal.removeEventListener("abort", onAbort);
  }
}

async function acquireInRedis(
  keyId: number,
  bytes: number,
  limit: number,
  signal?: AbortSignal
): Promise<() => void> {
  // Sharing the lease cannot depend on the separate Redis rate-limit toggle.
  const redis = getRedisClient({ allowWhenRateLimitDisabled: true });
  if (!redis) throw new LocalCapacityError();
  const key = `cch:large-body-key:v1:${keyId}`;
  const member = `${bytes}:${randomUUID()}`;
  const mutate = (action: "acquire" | "renew" | "release", ...args: number[]) =>
    redis.eval(MUTATE_LEASE, 1, key, action, member, LEASE_TTL_MS, ...args);
  const warn = (action: string, error: unknown) =>
    logger.warn(`[LargeBodyKeyBudget] Redis lease ${action} failed`, {
      error: error instanceof Error ? error.message : String(error),
    });
  const remove = () => {
    void mutate("release").catch((error) => warn("release", error));
  };
  const acquire = () => untilAborted(mutate("acquire", limit, bytes), signal);
  let acquired: unknown;
  try {
    acquired = await acquire();
    // Only recheck an explicit full ledger. Never retry transport failures, extend
    // an existing grant, or select a provider before the atomic reservation succeeds.
    if (acquired === 0 && bytes <= Math.min(limit / 2, MAX_WAITING_BYTES - waiting.bytes)) {
      waiting.bytes += bytes;
      try {
        for (const ms of [50, 150, 300, 500]) {
          await delay(ms, undefined, { signal });
          acquired = await acquire();
          if (acquired !== 0) break;
        }
      } finally {
        waiting.bytes -= bytes;
      }
    }
  } catch (error) {
    // The acquire may have reached Redis despite cancellation or transport failure.
    // Send cleanup behind it; the TTL is the fallback if delivery remains uncertain.
    remove();
    signal?.throwIfAborted();
    warn("acquire", error);
    throw new LocalCapacityError();
  }
  if (acquired !== 1) throw new LocalCapacityError();

  let released = false;
  let timer: NodeJS.Timeout;
  const schedule = (delay: number) => {
    timer = setTimeout(() => void renew(), delay);
    timer.unref?.();
  };
  const renew = async () => {
    try {
      if ((await mutate("renew")) !== 1) {
        if (!released) logger.warn("[LargeBodyKeyBudget] Redis lease expired before renewal");
        return;
      }
    } catch (error) {
      if (!released) {
        warn("renew", error);
        schedule(RENEW_RETRY_MS);
      }
      return;
    }
    if (!released) schedule(RENEW_INTERVAL_MS);
  };
  schedule(RENEW_INTERVAL_MS);
  return () => {
    released = true;
    clearTimeout(timer);
    remove();
  };
}

/** Charge original decoded bytes once, before any provider can be selected. */
export async function admitLargeBodyForKey(
  keyId: number,
  bytes: number,
  signal?: AbortSignal
): Promise<void> {
  if (!(bytes >= LARGE_BODY_BYTES)) return;
  const { CCH_LARGE_BODY_KEY_BUDGET_BYTES: limit, REDIS_URL: redisUrl } = getEnvConfig();
  if (limit === undefined) return;
  signal?.throwIfAborted();
  if (bytes > limit) throw new LocalCapacityError();
  // If a shared backend is configured, an outage must not turn it into a per-worker limit.
  const release = redisUrl?.trim()
    ? await acquireInRedis(keyId, bytes, limit, signal)
    : acquireLocally(keyId, bytes, limit);
  if (signal?.aborted || !attachRequestMemory({ reservedBytes: bytes, release })) {
    release();
    signal?.throwIfAborted();
    throw new LocalCapacityError();
  }
}

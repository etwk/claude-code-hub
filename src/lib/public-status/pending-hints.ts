import { randomUUID } from "node:crypto";
import type Redis from "ioredis";
import type { LeaderLock } from "@/lib/provider-endpoints/leader-lock";
import { MAX_PUBLIC_STATUS_RANGE_HOURS, PUBLIC_STATUS_INTERVAL_OPTIONS } from "./constants";
import { buildPublicStatusRebuildHintKey, PUBLIC_STATUS_REDIS_PREFIX } from "./redis-contract";

export const PUBLIC_STATUS_PENDING_HINTS_KEY = `${PUBLIC_STATUS_REDIS_PREFIX}:pending-hints`;
const HINT_TTL_MS = 5 * 60_000;
type HintRedis = Pick<Redis, "eval">;

export interface PublicStatusHintTarget {
  intervalMinutes: number;
  rangeHours: number;
  hintKey: string;
}

export interface PublicStatusHintRevision {
  indexed: string | null;
  legacy: string | null;
}

const targets: PublicStatusHintTarget[] = PUBLIC_STATUS_INTERVAL_OPTIONS.flatMap(
  (intervalMinutes) =>
    Array.from({ length: MAX_PUBLIC_STATUS_RANGE_HOURS }, (_, i) => {
      const target = { intervalMinutes, rangeHours: i + 1 };
      return { ...target, hintKey: buildPublicStatusRebuildHintKey(target) };
    })
);
const hintKeys = targets.map((target) => target.hintKey);
const supportedHintKeys = new Set(hintKeys);

const REDIS_TIME = `
local time = redis.call('TIME')
local now = tonumber(time[1]) * 1000 + math.floor(tonumber(time[2]) / 1000)
local function expiry(stamp)
  return tonumber(string.match(stamp, '^([0-9]+):'))
end
`;

// Keep one pending revision per target without sliding its original deadline. The old-format
// key is a shadow for old schedulers: their unconditional DEL cannot erase the indexed revision.
const ENQUEUE_HINT = `${REDIS_TIME}
local old = redis.call('HGET', KEYS[1], KEYS[2])
local legacyTtl = redis.call('PTTL', KEYS[2])
local ttl = tonumber(ARGV[3])
local deadline = old and expiry(old) or 0
if deadline <= now then
  deadline = now + (legacyTtl > 0 and legacyTtl or ttl)
end
redis.call('HSET', KEYS[1], KEYS[2], string.format('%.0f', deadline) .. ':' .. ARGV[1])
redis.call('PEXPIRE', KEYS[1], ttl)
if legacyTtl > 0 then return 0 end
redis.call('SET', KEYS[2], ARGV[2], 'PX', deadline - now)
return 1
`;

// Old producers can still write after a new leader starts. Exact-key probes cover the
// complete public target space (4 × 168 today), without a cursor, migration barrier or
// work that grows with unrelated Redis keys. Merge both formats before selecting targets.
const LIST_HINTS = `${REDIS_TIME}
local indexed = redis.call('HGETALL', KEYS[1])
local live = {}
for i = 1, #indexed, 2 do
  if expiry(indexed[i + 1]) > now then
    live[indexed[i]] = true
  else
    redis.call('HDEL', KEYS[1], indexed[i])
  end
end
local legacy = redis.call('MGET', unpack(KEYS, 2))
local result = {}
for i = 1, #legacy do
  if legacy[i] or live[KEYS[i + 1]] then
    result[#result + 1] = i
  end
end
return result
`;

// Sample immediately before rebuilding: an earlier target may have taken long enough
// for this hint to change or expire. Return both observed versions for compare-and-delete.
const READ_HINT = `${REDIS_TIME}
local indexed = redis.call('HGET', KEYS[1], KEYS[2])
if indexed and expiry(indexed) <= now then
  redis.call('HDEL', KEYS[1], KEYS[2])
  indexed = false
end
return { indexed, redis.call('GET', KEYS[2]) }
`;

const ACK_HINT = `
if redis.call('GET', KEYS[3]) ~= ARGV[1] then return 0 end
local indexed = redis.call('HGET', KEYS[1], KEYS[2])
if indexed and indexed ~= ARGV[2] then return 0 end
if indexed then
  redis.call('HDEL', KEYS[1], KEYS[2])
end
if ARGV[3] ~= '' and redis.call('GET', KEYS[2]) == ARGV[3] then
  redis.call('DEL', KEYS[2])
end
return 1
`;

export async function enqueuePublicStatusHint(
  redis: HintRedis,
  hintKey: string,
  payload: string
): Promise<"new" | "pending" | "unsupported"> {
  if (!supportedHintKeys.has(hintKey)) return "unsupported";
  const created = await redis.eval(
    ENQUEUE_HINT,
    2,
    PUBLIC_STATUS_PENDING_HINTS_KEY,
    hintKey,
    randomUUID(),
    payload,
    HINT_TTL_MS
  );
  return created === 1 ? "new" : "pending";
}

export async function listPublicStatusHints(redis: HintRedis): Promise<PublicStatusHintTarget[]> {
  const positions = (await redis.eval(
    LIST_HINTS,
    hintKeys.length + 1,
    PUBLIC_STATUS_PENDING_HINTS_KEY,
    ...hintKeys
  )) as number[];
  return positions.map((position) => targets[position - 1]);
}

export async function readPublicStatusHint(
  redis: HintRedis,
  hintKey: string
): Promise<PublicStatusHintRevision | null> {
  const [indexed, legacy] = (await redis.eval(
    READ_HINT,
    2,
    PUBLIC_STATUS_PENDING_HINTS_KEY,
    hintKey
  )) as [string | null, string | null];
  return indexed || legacy ? { indexed, legacy } : null;
}

export async function acknowledgePublicStatusHint(
  redis: HintRedis,
  hintKey: string,
  observed: PublicStatusHintRevision,
  lock: LeaderLock
): Promise<void> {
  if (lock.lockType !== "redis") return;
  await redis.eval(
    ACK_HINT,
    3,
    PUBLIC_STATUS_PENDING_HINTS_KEY,
    hintKey,
    lock.key,
    lock.lockId,
    observed.indexed ?? "",
    observed.legacy ?? ""
  );
}

import "server-only";

import type { ActionResult } from "@/actions/types";
import type { UsageLogsExportFormat, UsageLogsExportStatus } from "@/actions/usage-logs";
import { getSession } from "@/lib/auth";
import { getRedisClient } from "@/lib/redis/client";
import { RedisKVStore } from "@/lib/redis/redis-kv-store";

export const EXPORT_CHUNK_BYTES = 256 * 1024;
const JOB_TTL_SECONDS = 15 * 60;
const STATUS_PREFIX = "cch:usage-logs:export:status:";
const REDIS_STRING_LIMIT = 512 * 1024 * 1024;

interface Artifact {
  bytes: number;
  chunks: number;
}

export interface ExportJob extends UsageLogsExportStatus {
  ownerUserId: number;
  artifact?: Artifact;
}

export const exportStatusStore = new RedisKVStore<ExportJob>({
  prefix: STATUS_PREFIX,
  defaultTtlSeconds: JOB_TTL_SECONDS,
});

// Read results from jobs completed by the previous version during the TTL window.
const legacyResultStore = new RedisKVStore<string>({
  prefix: "cch:usage-logs:export:result:",
  defaultTtlSeconds: JOB_TTL_SECONDS,
});

function artifactKeys(jobId: string): [string, string] {
  const statusKey = `${STATUS_PREFIX}${jobId}`;
  // The untagged status key already exists in production. Hash the entire key
  // as the chunk key's tag so the two keys also share a Redis Cluster slot.
  return [statusKey, `cch:usage-logs:export:chunks:{${statusKey}}`];
}

const APPEND_CHUNK = `
local ttl = redis.call('PTTL', KEYS[1])
if ttl <= 0 then return 0 end
redis.call('HSET', KEYS[2], ARGV[1], ARGV[2])
redis.call('PEXPIRE', KEYS[2], ttl)
return 1`;

// Keep status and artifact on the same lease. Publishing completion is atomic
// with checking the artifact still exists, and cannot revive an expired job.
const UPDATE_JOB = `
if redis.call('EXISTS', KEYS[1]) == 0 then return 0 end
if tonumber(ARGV[3]) > 0 and redis.call('HLEN', KEYS[2]) ~= tonumber(ARGV[3]) then
  return -1
end
redis.call('SETEX', KEYS[1], ARGV[1], ARGV[2])
redis.call('EXPIRE', KEYS[2], ARGV[1])
return 1`;

// An ambiguous timeout completing a job must not delete an already-published
// artifact. Unreachable partial artifacts still have their Redis TTL.
const FAIL_JOB = `
local current = redis.call('GET', KEYS[1])
if current and cjson.decode(current).status == 'completed' then return end
redis.call('UNLINK', KEYS[2])
if current then redis.call('SETEX', KEYS[1], ARGV[1], ARGV[2]) end`;

function redisForExport() {
  const redis = getRedisClient({ allowWhenRateLimitDisabled: true });
  if (redis?.status !== "ready") throw new Error("Export storage is unavailable");
  return redis;
}

export class ExportJobExpired extends Error {}

export class ExportSizeExceeded extends Error {
  constructor(message = "Export exceeds the maximum file size; narrow the filters and try again.") {
    super(message);
  }
}

export async function updateExportJob(job: ExportJob): Promise<void> {
  const updated = await redisForExport().eval(
    UPDATE_JOB,
    2,
    ...artifactKeys(job.jobId),
    JOB_TTL_SECONDS,
    JSON.stringify(job),
    job.artifact?.chunks ?? 0
  );
  if (updated === 0) throw new ExportJobExpired();
  if (updated !== 1) throw new Error("Export artifact is incomplete");
}

export async function failExportJob(job: ExportJob): Promise<void> {
  await redisForExport().eval(
    FAIL_JOB,
    2,
    ...artifactKeys(job.jobId),
    JOB_TTL_SECONDS,
    JSON.stringify(job)
  );
}

export function createExportWriter(jobId: string, format: UsageLogsExportFormat) {
  // Keep the previous Redis single-value ceiling. XLSX previously needed
  // another 4/3 for base64 plus JSON quotes.
  const maxBytes =
    format === "xlsx" ? Math.floor((REDIS_STRING_LIMIT - 2) / 4) * 3 : REDIS_STRING_LIMIT;
  const keys = artifactKeys(jobId);
  const buffer = Buffer.allocUnsafe(EXPORT_CHUNK_BYTES);
  let pending = 0;
  let bytes = 0;
  let chunks = 0;

  async function flush() {
    if (!pending) return;
    const stored = await redisForExport().eval(
      APPEND_CHUNK,
      2,
      ...keys,
      chunks,
      buffer.subarray(0, pending)
    );
    if (stored === 0) throw new ExportJobExpired();
    chunks += 1;
    pending = 0;
  }

  return {
    async write(data: Uint8Array) {
      bytes += data.byteLength;
      if (bytes > maxBytes) throw new ExportSizeExceeded();
      let offset = 0;
      while (offset < data.byteLength) {
        const size = Math.min(buffer.length - pending, data.byteLength - offset);
        buffer.set(data.subarray(offset, offset + size), pending);
        pending += size;
        offset += size;
        if (pending === buffer.length) await flush();
      }
    },
    async finish(): Promise<Artifact> {
      await flush();
      return { bytes, chunks };
    },
  };
}

export async function getOwnedExportJob(jobId: string): Promise<ActionResult<ExportJob>> {
  const session = await getSession();
  if (!session) return { ok: false, error: "未登录" };
  const job = await exportStatusStore.get(jobId);
  return job?.ownerUserId === session.user.id
    ? { ok: true, data: job }
    : { ok: false, error: "Export job not found or expired" };
}

interface ExportDownload {
  body: ReadableStream<Uint8Array>;
  bytes: number;
  format: UsageLogsExportFormat;
  filename: string;
}

export async function openUsageLogsExportDownload(
  jobId: string,
  signal?: AbortSignal
): Promise<ActionResult<ExportDownload>> {
  signal?.throwIfAborted();
  const owned = await getOwnedExportJob(jobId);
  if (!owned.ok) return owned;
  const job = owned.data;
  if (job.status === "failed") return { ok: false, error: job.error || "Export failed" };
  if (job.status !== "completed") return { ok: false, error: "Export not yet completed" };

  const fileMissing = "Export file not found or expired";
  const metadata = { format: job.format, filename: `usage-logs-${jobId}.${job.format}` };
  const artifact = job.artifact;
  if (!artifact) {
    const legacy = await legacyResultStore.get(`${jobId}:result`);
    signal?.throwIfAborted();
    if (legacy === null) return { ok: false, error: fileMissing };
    const bytes = Buffer.from(legacy, job.format === "xlsx" ? "base64" : "utf8");
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
        controller.close();
      },
    });
    return { ok: true, data: { ...metadata, body, bytes: bytes.length } };
  }

  let index = 0;
  const key = artifactKeys(jobId)[1];
  const readChunk = async () => {
    signal?.throwIfAborted();
    const chunk = await redisForExport().hgetBuffer(key, String(index));
    signal?.throwIfAborted();
    const size = Math.min(EXPORT_CHUNK_BYTES, artifact.bytes - index * EXPORT_CHUNK_BYTES);
    return chunk?.length === size ? chunk : null;
  };
  let first = await readChunk();
  if (!first) return { ok: false, error: fileMissing };
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const chunk = first ?? (await readChunk());
        first = null;
        if (cancelled) return;
        signal?.throwIfAborted();
        // Headers may already have been sent. Error the body rather than
        // silently delivering a truncated file as a successful download.
        if (!chunk) throw new Error(fileMissing);
        controller.enqueue(chunk);
        if (++index === artifact.chunks) controller.close();
      },
      cancel() {
        cancelled = true;
        first = null;
      },
    },
    { highWaterMark: 0 }
  );
  return { ok: true, data: { ...metadata, body, bytes: artifact.bytes } };
}

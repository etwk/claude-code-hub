import { promisify } from "node:util";
import { getHeapStatistics } from "node:v8";
import { constants, zstdCompress } from "node:zlib";
import type { MemoryGovernor } from "@/lib/memory/governor";

const compress = promisify(zstdCompress);
const MIB = 1024 * 1024;
const paths = new Set(["/v1/chat/completions", "/v1/responses", "/v1/messages"]);

// Only the final HTTP representation changes. Retries, snapshots and other providers
// keep the uncompressed request. Never retry a dispatched POST to negotiate a codec.
export async function encodeUpstreamJson(
  url: string,
  init: Omit<RequestInit, "body"> & { body?: unknown },
  origins: readonly string[],
  governor: MemoryGovernor
) {
  if (!origins.length || init.method !== "POST" || typeof init.body !== "string") return null;
  const target = new URL(url);
  if (!origins.includes(target.origin) || !paths.has(target.pathname)) return null;
  const headers = new Headers(init.headers);
  if (
    headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json" ||
    [
      "content-encoding",
      "content-md5",
      "content-digest",
      "digest",
      "signature",
      "signature-input",
      "transfer-encoding",
    ].some((h) => headers.has(h))
  )
    return null;
  const bytes = Buffer.byteLength(init.body);
  if (bytes < 128 * 1024 || bytes > 16 * MIB) return null;
  init.signal?.throwIfAborted();
  // UTF-8 input, output blocks, contiguous result and compressor workspace.
  // Under pressure use the original body rather than waiting on our own input lease.
  const capacity = 3 * bytes + 4 * MIB;
  const heap = getHeapStatistics();
  if (capacity > (heap.heap_size_limit - heap.used_heap_size) * 0.5) return null;
  const lease = await governor.tryLeaseOptional(
    capacity,
    "body_materialize",
    init.signal ?? undefined
  );
  if (!lease) {
    init.signal?.throwIfAborted();
    return null;
  }
  let retained = false;
  try {
    init.signal?.throwIfAborted();
    const body = await compress(Buffer.from(init.body), {
      params: { [constants.ZSTD_c_compressionLevel]: 1, [constants.ZSTD_c_checksumFlag]: 1 },
    });
    init.signal?.throwIfAborted();
    if (body.length >= bytes) return null;
    headers.delete("content-length");
    headers.set("content-encoding", "zstd");
    lease.shrinkTo(body.buffer.byteLength);
    retained = true;
    return { body, headers, lease };
  } finally {
    if (!retained) lease.release();
  }
}

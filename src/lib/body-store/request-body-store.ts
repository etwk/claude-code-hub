import { Readable } from "node:stream";
import { getHeapStatistics } from "node:v8";
import {
  createBrotliDecompress,
  createGunzip,
  createInflate,
  createInflateRaw,
  createZstdDecompress,
} from "node:zlib";
import { ProxyError } from "@/app/v1/_lib/proxy/errors";
import {
  MAX_COMPRESSED_REQUEST_BYTES,
  MAX_CONTENT_ENCODING_LAYERS,
  MAX_DECOMPRESSED_REQUEST_BYTES,
  parseContentEncoding,
} from "@/app/v1/_lib/proxy/request-body-codec";
import { getMemoryGovernor, LocalCapacityError, type MemoryLease } from "@/lib/memory/governor";
import { attachRequestMemory } from "@/lib/memory/request-lifetime";
import { AllocationEstimate } from "./allocation-estimate";
import { ByteStore, STORE_SCRATCH_BYTES } from "./byte-store";

const supported = new Set(["gzip", "x-gzip", "br", "deflate", "zstd"]);
const allocations = new FinalizationRegistry<MemoryLease>((lease) => lease.release());

/** HTTP 租约随响应和后台消费者结束归还；独立调用方保留 GC 兜底。 */
export function retainRequestMemory(owner: object, lease: MemoryLease): void {
  if (!attachRequestMemory(lease)) allocations.register(owner, lease);
}

/** How long a request body waits for memory across its reading and parsing phases. */
const ADMISSION_WAIT_MS = 20000;

/**
 * Ordinary JSON values, chat values with deferred string fields, or raw bytes with
 * separate reservations for the fields parsed by the media endpoints.
 */
export type RequestBodyUse = "values" | "bytes" | "chat";

// The governor shares a RAM budget across workers. A single worker can run out of V8 heap
// well before that budget is spent, and concurrent disk reads all see the same free heap.
// Account for outstanding large parses synchronously, before reading them back from disk.
const heapKey = Symbol.for("cch.requestHeap");
const heapState = globalThis as typeof globalThis & { [heapKey]?: { reserved: number } };
const heapBudget = (heapState[heapKey] ??= { reserved: 0 });

function guardHeap(
  lease: MemoryLease,
  peak: number,
  retained: number,
  external = 0,
  bulk = peak >= 1024 ** 2
): MemoryLease {
  if (!getMemoryGovernor().enabled) return lease;
  const heap = getHeapStatistics();
  // Small work still gets the physical headroom check but isn't queued behind bulk work.
  if (
    peak > (heap.heap_size_limit - heap.used_heap_size) / 2 ||
    (bulk && peak + heapBudget.reserved > heap.heap_size_limit / 2)
  ) {
    throw new LocalCapacityError();
  }
  if (!bulk) return lease;
  let charged = peak;
  heapBudget.reserved += charged;
  return {
    get reservedBytes() {
      return lease.reservedBytes;
    },
    tryGrow: lease.tryGrow,
    tryGrowAsync: lease.tryGrowAsync,
    shrinkTo(bytes) {
      lease.shrinkTo(bytes);
      if (charged > retained && bytes <= retained + external) {
        heapBudget.reserved -= charged - retained;
        charged = retained;
      }
    },
    release() {
      heapBudget.reserved -= charged;
      charged = 0;
      lease.release();
    },
  };
}

/**
 * Reserve, for the request's lifetime, the JSON values parsed out of a body held as bytes.
 * Shrink the lease to the estimate's retainedBytes once parsing is done.
 */
export async function reserveParsedValues(
  request: Request,
  parsed: AllocationEstimate
): Promise<MemoryLease> {
  const lease = await getMemoryGovernor().acquire(
    parsed.capacityBytes,
    request.signal,
    ADMISSION_WAIT_MS,
    "body_materialize"
  );
  try {
    const guarded = guardHeap(lease, parsed.capacityBytes, parsed.retainedBytes);
    retainRequestMemory(request, guarded);
    return guarded;
  } catch (error) {
    lease.release();
    throw error;
  }
}

/**
 * Restores the full working set per field or, for a native fallback, all at once.
 */
export interface ChatBudget {
  check(): void;
  reserve(size?: number): (() => void) | undefined;
}

/**
 * The raw bytes already have a lease. Only a consumer that actually needs a JS string
 * pays for decoding and a possible rewrite. Accessors run synchronously, so never queue
 * behind a competing request while holding the buffer. A failed promotion is terminal:
 * a best-effort consumer must not swallow a rejection and forward an unchecked body.
 */
function deferredChatBudget(owner: ArrayBuffer, bytes: number): ChatBudget {
  let failure: unknown;
  let remaining = bytes;
  return {
    check() {
      if (failure) throw failure;
    },
    reserve(size = remaining) {
      this.check();
      if (!remaining) return;
      const peak = AllocationEstimate.parsePeak(size);
      const retained = AllocationEstimate.parseRetained(size);
      const lease = getMemoryGovernor().tryLease(peak, "body_materialize");
      try {
        if (!lease) throw new LocalCapacityError();
        const guarded = guardHeap(lease, peak, retained, 0, true);
        retainRequestMemory(owner, guarded);
        remaining -= size;
        return () => guarded.shrinkTo(retained);
      } catch (error) {
        lease?.release();
        failure = error;
        throw error;
      }
    },
  };
}

/** 入站流只有一个消费者；大正文可重读落盘，解压逐块校验输出上限。 */
export async function loadRequestBody(
  request: Request,
  decode = true,
  maxBodyBytes?: number,
  use: RequestBodyUse = "values"
): Promise<{
  buffer: ArrayBuffer;
  originalByteLength: number;
  encoding: string | null;
  lease: MemoryLease;
  /** 调用方完成解析后应把 lease 收缩到该值。 */
  retainedBytes: number;
  indexedChat: boolean;
  deferred?: ChatBudget;
}> {
  const governor = getMemoryGovernor();
  const started = performance.now();
  const remaining = () => Math.max(0, ADMISSION_WAIT_MS - (performance.now() - started));
  const encodings = decode ? parseContentEncoding(request.headers.get("content-encoding")) : [];
  const compressed = encodings.length === 1 && supported.has(encodings[0]);
  const wireLimit = compressed
    ? Math.min(MAX_COMPRESSED_REQUEST_BYTES, maxBodyBytes ?? Infinity)
    : (maxBodyBytes ?? Infinity);
  const decodedLimit = Math.min(MAX_DECOMPRESSED_REQUEST_BYTES, maxBodyBytes ?? Infinity);
  // Reserve both decoder phases atomically so compressed requests cannot each
  // retain raw scratch while waiting for another request's decoder scratch.
  const rawLease = await governor.acquire(
    STORE_SCRATCH_BYTES * (compressed ? 2 : 1),
    request.signal,
    remaining(),
    "body_read"
  );
  let decodedLease: MemoryLease | null = null;
  let materializedLease: MemoryLease | null = null;
  const raw = new ByteStore(rawLease, { signal: request.signal });
  let decoded: ByteStore | null = null;
  let originalByteLength = 0;
  // Recognized compressed input is never materialized as JSON; estimate only
  // the retained plaintext (or the original bytes for passthrough encodings).
  const values = use !== "bytes";
  const rawEstimate = compressed ? undefined : new AllocationEstimate();
  let estimate = rawEstimate;
  try {
    if (compressed) {
      // There is no async boundary between returning this portion and taking it
      // as an independent lease, so no competing request can claim it.
      rawLease.shrinkTo(STORE_SCRATCH_BYTES);
      decodedLease = governor.tryLease(STORE_SCRATCH_BYTES, "body_decode");
      if (!decodedLease) throw new LocalCapacityError();
    }
    const reader = request.body?.getReader();
    const readStarted = performance.now();
    if (reader) {
      const onAbort = () => {
        void reader.cancel(request.signal.reason).catch(() => undefined);
      };
      request.signal.addEventListener("abort", onAbort, { once: true });
      try {
        while (true) {
          if (request.signal.aborted) throw request.signal.reason;
          const { done, value } = await reader.read();
          if (request.signal.aborted) throw request.signal.reason;
          if (done) break;
          originalByteLength += value.byteLength;
          if (encodings.length > MAX_CONTENT_ENCODING_LAYERS)
            throw new ProxyError(
              `Too many content-encoding layers (${encodings.length}); at most ${MAX_CONTENT_ENCODING_LAYERS} are allowed.`,
              400
            );
          if (originalByteLength > wireLimit)
            throw new ProxyError(
              `${compressed ? "Compressed request" : "Request"} body exceeds the maximum allowed size (${wireLimit} bytes).`,
              413
            );
          await raw.append(value);
          rawEstimate?.feed(value);
        }
      } catch (error) {
        void reader.cancel(error).catch(() => undefined);
        throw error;
      } finally {
        request.signal.removeEventListener("abort", onAbort);
        reader.releaseLock();
      }
    }
    governor.observe("body_read", performance.now() - readStarted, originalByteLength);
    const decodeStarted = performance.now();
    let source = raw;
    let encoding: string | null = null;
    if (compressed && originalByteLength > 0 && decodedLease) {
      const run = async (rawDeflate: boolean) => {
        const decodedEstimate = new AllocationEstimate();
        decoded = new ByteStore(decodedLease!, { signal: request.signal });
        const options = { chunkSize: 64 * 1024 };
        const decoder =
          encodings[0] === "zstd"
            ? createZstdDecompress(options)
            : encodings[0] === "br"
              ? createBrotliDecompress(options)
              : encodings[0] === "deflate"
                ? rawDeflate
                  ? createInflateRaw(options)
                  : createInflate(options)
                : createGunzip(options);
        const input = Readable.fromWeb(raw.stream() as import("node:stream/web").ReadableStream);
        const onAbort = () => decoder.destroy(new Error("Request aborted"));
        request.signal.addEventListener("abort", onAbort, { once: true });
        input.on("error", (error) => decoder.destroy(error));
        input.pipe(decoder);
        let size = 0;
        try {
          for await (const chunk of decoder) {
            if (request.signal.aborted) throw request.signal.reason;
            size += chunk.byteLength;
            if (size > decodedLimit)
              throw new ProxyError(
                `Request body exceeds the maximum decompressed size (${decodedLimit} bytes).`,
                413
              );
            await decoded.append(chunk);
            decodedEstimate.feed(chunk);
          }
        } finally {
          request.signal.removeEventListener("abort", onAbort);
          input.destroy();
          decoder.destroy();
        }
        return decodedEstimate;
      };
      try {
        estimate = await run(false);
      } catch (error) {
        if (
          encodings[0] === "deflate" &&
          (error as NodeJS.ErrnoException)?.code === "Z_DATA_ERROR"
        ) {
          await (decoded as ByteStore | null)?.dispose();
          decodedLease.shrinkTo(STORE_SCRATCH_BYTES);
          try {
            estimate = await run(true);
          } catch (fallback) {
            if ((fallback as NodeJS.ErrnoException)?.code?.startsWith("Z_"))
              throw new ProxyError("Failed to decode 'deflate' request body", 400);
            throw fallback;
          }
        } else {
          if (
            /^(Z_|ZSTD_|ERR__ERROR_|ERR_BROTLI_|ERR_PADDING_)/.test(
              (error as NodeJS.ErrnoException)?.code ?? ""
            )
          )
            throw new ProxyError(`Failed to decode '${encodings[0]}' request body`, 400);
          throw error;
        }
      }
      source = decoded!;
      encoding = encodings[0];
      await raw.dispose(() => rawLease.release());
    }
    // An empty body with a supported Content-Encoding has no decoding phase.
    estimate ??= new AllocationEstimate();
    // Held bytes are one ArrayBuffer outside the V8 heap, the same before and after parsing,
    // and an index of the members is charged by their structure before it is built.
    const indexedChat =
      use === "chat" &&
      source.byteLength >= 1024 ** 2 &&
      estimate.structureBytes <= source.byteLength / 4;
    // One external copy, plus the normal parse/serialize allowance for eager fields.
    const deferred = indexedChat ? estimate.deferredChatBytes : 0;
    // Include a bounded window for identity hashing, probe matching and escaping, plus
    // space for the lazy property descriptors shared by all attempts.
    const views = deferred ? STORE_SCRATCH_BYTES + estimate.chatViewBytes : 0;
    const capacityBytes = values
      ? estimate.capacityBytes - AllocationEstimate.parsePeak(deferred) + views
      : estimate.indexedBytes;
    const retainedBytes = values
      ? estimate.retainedBytes - AllocationEstimate.parseRetained(deferred) + views
      : estimate.indexedBytes;
    governor.observe("body_decode", performance.now() - decodeStarted, source.byteLength);
    const materializeStarted = performance.now();
    // 完整过滤、重写仍需要对象。其短期物化由独立租约约束，不给每个小请求预占 100 MiB。
    materializedLease = governor.tryLease(capacityBytes, "body_materialize");
    if (!materializedLease) {
      await source.releaseMemoryForAdmission();
      // The parked store holds no memory while queued. Its next disk read has
      // scratch reserved together with the entire materialization working set.
      materializedLease = await governor.acquire(
        capacityBytes + STORE_SCRATCH_BYTES,
        request.signal,
        remaining(),
        "body_materialize"
      );
      // Return scratch to the store's independent owner before starting I/O.
      // A timed-out read can outlive materialization and must keep its scratch
      // until the kernel operation and store cleanup actually settle.
      materializedLease.shrinkTo(capacityBytes);
      source.restoreMemoryAfterAdmission();
    }
    materializedLease = guardHeap(
      materializedLease,
      values ? capacityBytes - deferred : estimate.structureBytes,
      values ? retainedBytes - deferred : estimate.structureBytes,
      deferred
    );
    const buffer = await source.arrayBuffer();
    governor.observe("body_materialize", performance.now() - materializeStarted, source.byteLength);
    const lease = materializedLease;
    materializedLease = null;
    return {
      buffer,
      encoding,
      originalByteLength,
      lease,
      retainedBytes,
      indexedChat,
      deferred: deferred ? deferredChatBudget(buffer, deferred) : undefined,
    };
  } finally {
    // A cancelled direct disk read may still pin the destination in the kernel. Return
    // its charge alongside that store's scratch only after its last I/O has settled.
    await Promise.allSettled([
      raw.dispose(() => {
        rawLease.release();
        if (!decoded) materializedLease?.release();
      }),
      (decoded as ByteStore | null)?.dispose(() => {
        decodedLease?.release();
        materializedLease?.release();
      }),
    ]);
    if (!decoded) decodedLease?.release();
  }
}

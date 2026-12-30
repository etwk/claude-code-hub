// @vitest-environment node
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import path from "node:path";
import {
  brotliCompressSync,
  deflateRawSync,
  deflateSync,
  gzipSync,
  zstdCompressSync,
} from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AllocationEstimate } from "@/lib/body-store/allocation-estimate";
import { ByteStore, STORE_SCRATCH_BYTES } from "@/lib/body-store/byte-store";
import { loadRequestBody } from "@/lib/body-store/request-body-store";
import { getMemoryGovernor, LocalCapacityError } from "@/lib/memory/governor";
import { MemoryGovernor } from "../../../server-lib/memory-governor";

let testDirectory: string;
beforeEach(async () => {
  // Exercise the real admission implementation without depending on the host's
  // instantaneous free RAM when the parallel test worker first loads it.
  const governor = new MemoryGovernor({
    limit: 64 * 1024 ** 2,
    remote: false,
    monitor: false,
    enabled: true,
  });
  vi.spyOn(getMemoryGovernor(), "acquire").mockImplementation((...args) =>
    governor.acquire(...args)
  );
  vi.spyOn(getMemoryGovernor(), "tryLease").mockImplementation((bytes) => governor.tryLease(bytes));
  getMemoryGovernor().setEnabled(true);
  // 使用工作区所在磁盘，避免 Linux 的 /tmp 挂载为 tmpfs。
  const root = path.join(process.cwd(), "tmp");
  await mkdir(root, { recursive: true });
  testDirectory = await mkdtemp(path.join(root, "cch-body-test-"));
  vi.stubEnv("CCH_MEMORY_SPILL_DIR", testDirectory);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  getMemoryGovernor().setEnabled(false);
  await rm(testDirectory, { recursive: true, force: true });
});
describe("内存/磁盘共享正文", () => {
  it("容量耗尽时逐块落盘，精确回放，重复释放不泄漏文件", async () => {
    const directory = await mkdtemp(path.join(testDirectory, "case-"));
    const governor = new MemoryGovernor({
      limit: STORE_SCRATCH_BYTES,
      monitor: false,
      remote: false,
      enabled: true,
    });
    const lease = await governor.acquire(STORE_SCRATCH_BYTES);
    const store = new ByteStore(lease, { directory, ioTimeoutMs: 5000 });
    try {
      const bytes = new TextEncoder().encode("大上下文\n".repeat(100000));
      for (let i = 0; i < bytes.length; i += 31931)
        await store.append(bytes.subarray(i, i + 31931));
      expect(store.spilled).toBe(true);
      expect(store.retainedByteLength).toBe(0);
      expect(Buffer.compare(Buffer.from(await store.arrayBuffer()), bytes)).toBe(0);
      expect(Buffer.compare(Buffer.from(await store.arrayBuffer()), bytes)).toBe(0);
      expect(governor.snapshot().usedBytes).toBe(STORE_SCRATCH_BYTES);
      await store.dispose();
      await store.dispose();
      expect(await readdir(directory)).toEqual([]);
    } finally {
      await store.dispose();
      lease.release();
      await rm(directory, { recursive: true, force: true });
    }
  });
  it("落盘配额不足返回本地过载并清理已创建文件", async () => {
    const directory = await mkdtemp(path.join(testDirectory, "case-"));
    const governor = new MemoryGovernor({
      limit: STORE_SCRATCH_BYTES,
      monitor: false,
      remote: false,
      enabled: true,
    });
    const lease = await governor.acquire(STORE_SCRATCH_BYTES);
    const store = new ByteStore(lease, { directory, maxDiskBytes: 32 });
    try {
      await expect(store.append(new Uint8Array(33))).rejects.toBeInstanceOf(LocalCapacityError);
      await store.dispose();
      expect(await readdir(directory)).toEqual([]);
    } finally {
      await store.dispose();
      lease.release();
      await rm(directory, { recursive: true, force: true });
    }
  });
  it("小正文保持内存并持有自有块，避免小视图挂住大 backing buffer", async () => {
    const governor = new MemoryGovernor({
      limit: 1024 * 1024,
      monitor: false,
      remote: false,
      enabled: true,
    });
    const lease = await governor.acquire(STORE_SCRATCH_BYTES);
    const store = new ByteStore(lease);
    const parent = new Uint8Array(16 * 1024 * 1024);
    parent[0] = 42;
    await store.append(parent.subarray(0, 1));
    parent[0] = 99;
    expect(new Uint8Array(await store.arrayBuffer())).toEqual(new Uint8Array([42]));
    expect(store.retainedByteLength).toBe(64 * 1024);
    await store.dispose();
    lease.release();
  });
});

describe("单消费者与流式解压", () => {
  const text = JSON.stringify({
    model: "test",
    messages: [{ role: "user", content: "你好，large body".repeat(60000) }],
  });
  it.each([
    ["gzip", gzipSync],
    ["x-gzip", gzipSync],
    ["br", brotliCompressSync],
    ["deflate", deflateSync],
    ["deflate", deflateRawSync],
    ["zstd", zstdCompressSync],
  ] as const)("%s 正文超过热内存阈值仍完整兼容", async (encoding, compress) => {
    const compressed = compress(Buffer.from(text));
    const request = new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "content-encoding": encoding },
      body: compressed,
    });
    const clone = vi.spyOn(request, "clone");
    let estimatedBytes = 0;
    const originalFeed = AllocationEstimate.prototype.feed;
    const feed = vi.spyOn(AllocationEstimate.prototype, "feed").mockImplementation(function (
      this: AllocationEstimate,
      chunk
    ) {
      estimatedBytes += chunk.byteLength;
      originalFeed.call(this, chunk);
    });
    const result = await loadRequestBody(request).finally(() => feed.mockRestore());
    try {
      expect(estimatedBytes).toBe(Buffer.byteLength(text));
      expect(new TextDecoder().decode(result.buffer)).toBe(text);
      expect(result.encoding).toBe(encoding);
      expect(result.originalByteLength).toBe(compressed.byteLength);
      expect(clone).not.toHaveBeenCalled();
    } finally {
      result.lease.release();
    }
  });
  it.each(["gzip", "br", "deflate", "zstd"])("%s 损坏输入为客户端 400", async (encoding) => {
    await expect(
      loadRequestBody(
        new Request("http://localhost/v1/messages", {
          method: "POST",
          headers: { "content-encoding": encoding },
          body: "not compressed",
        })
      )
    ).rejects.toMatchObject({ statusCode: 400 });
  });
  it("enforces separate wire and decoded limits without spilling orphaned bytes", async () => {
    const compressed = gzipSync("a".repeat(16 * 1024));
    const makeRequest = () =>
      new Request("http://localhost/v1/messages", {
        method: "POST",
        headers: { "content-encoding": "gzip" },
        body: compressed,
      });
    await expect(loadRequestBody(makeRequest(), true, compressed.length - 1)).rejects.toMatchObject(
      {
        statusCode: 413,
        message: expect.stringContaining("Compressed request"),
      }
    );
    await expect(loadRequestBody(makeRequest(), true, 1024)).rejects.toMatchObject({
      statusCode: 413,
      message: expect.stringContaining("decompressed size"),
    });
    expect(await readdir(testDirectory)).toEqual([]);
  });

  it("cancels a pending compressed input reader on client abort", async () => {
    const controller = new AbortController();
    const started = Promise.withResolvers<void>();
    const cancel = vi.fn();
    const request = new Request("http://localhost/v1/messages", {
      method: "POST",
      headers: { "content-encoding": "gzip" },
      body: new ReadableStream({ pull: () => started.resolve(), cancel }, { highWaterMark: 0 }),
      duplex: "half",
      signal: controller.signal,
    } as RequestInit);
    const loaded = loadRequestBody(request);
    await started.promise;
    const reason = new Error("client disconnected");
    controller.abort(reason);
    await expect(loaded).rejects.toBe(reason);
    expect(cancel).toHaveBeenCalledWith(reason);
    expect(await readdir(testDirectory)).toEqual([]);
  });

  it("preserves opaque and empty bodies without decoding", async () => {
    for (const [encoding, input] of [
      ["unknown", "wire"],
      ["gzip, br", ""],
      ["gzip", ""],
    ]) {
      const result = await loadRequestBody(
        new Request("http://localhost/v1/messages", {
          method: "POST",
          headers: { "content-encoding": encoding },
          body: input,
        })
      );
      expect(new TextDecoder().decode(result.buffer)).toBe(input);
      expect(result.encoding).toBeNull();
      result.lease.release();
    }
  });
});

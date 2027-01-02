// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ByteStore, STORE_SCRATCH_BYTES } from "@/lib/body-store/byte-store";
import { runStreamContentGate } from "@/app/v1/_lib/proxy/stream-gate/stream-content-gate";
import { getMemoryGovernor, LocalCapacityError } from "@/lib/memory/governor";
import { logger } from "@/lib/logger";
import { MemoryGovernor } from "../../../server-lib/memory-governor";
import { getSpoolBudget } from "../../../server-lib/spool-directory";

const disk = vi.hoisted(() => ({
  mkdir: vi.fn(),
  statfs: vi.fn(),
  mkdtemp: vi.fn(),
  open: vi.fn(),
  rm: vi.fn(),
  write: vi.fn(),
  read: vi.fn(),
  close: vi.fn(),
}));
vi.mock("node:fs/promises", () => disk);
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn() } }));
beforeEach(() => getMemoryGovernor().setEnabled(true));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  getMemoryGovernor().setEnabled(false);
});

describe("磁盘故障与取消", () => {
  function setup(limit = STORE_SCRATCH_BYTES) {
    disk.statfs.mockResolvedValue({ type: 0, bavail: 1024 ** 3, bsize: 4096 });
    disk.mkdtemp.mockResolvedValue("C:/cch-test-spool/owned");
    disk.open.mockResolvedValue({ write: disk.write, read: disk.read, close: disk.close });
    const governor = new MemoryGovernor({
      limit,
      remote: false,
      monitor: false,
      enabled: true,
    });
    const lease = governor.tryLease(STORE_SCRATCH_BYTES)!;
    return { governor, lease };
  }

  it.each(["timeout", "abort"])("%s 结束请求等待，在途写入结束后才归还容量", async (mode) => {
    vi.useFakeTimers();
    const { governor, lease } = setup();
    let finish!: (value: { bytesWritten: number }) => void;
    disk.write.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        })
    );
    const controller = new AbortController();
    const store = new ByteStore(lease, { signal: controller.signal });
    const append = store.append(new Uint8Array(100));
    const rejected = expect(append).rejects.toBeInstanceOf(
      mode === "timeout" ? LocalCapacityError : DOMException
    );
    await vi.advanceTimersByTimeAsync(1);
    expect(disk.write).toHaveBeenCalledOnce();
    if (mode === "timeout") await vi.advanceTimersByTimeAsync(19999);
    else controller.abort();
    await rejected;
    await store.dispose(() => lease.release());
    expect(governor.snapshot().usedBytes).toBe(STORE_SCRATCH_BYTES);
    expect(disk.close).not.toHaveBeenCalled();
    finish({ bytesWritten: 100 });
    await vi.advanceTimersByTimeAsync(0);
    expect(disk.close).toHaveBeenCalledOnce();
    expect(disk.rm).toHaveBeenCalledOnce();
    expect(governor.snapshot().usedBytes).toBe(0);
    await expect(store.append(new Uint8Array(1))).rejects.toBeInstanceOf(LocalCapacityError);
  });

  it("拒绝 tmpfs，并清理打开文件失败留下的目录", async () => {
    const { lease } = setup();
    disk.statfs.mockResolvedValueOnce({ type: 0x01021994, bavail: 100, bsize: 4096 });
    const ram = new ByteStore(lease);
    await expect(ram.append(new Uint8Array(1))).rejects.toBeInstanceOf(LocalCapacityError);
    await ram.dispose();
    disk.open.mockRejectedValueOnce(new Error("disk failure"));
    const failed = new ByteStore(lease);
    await expect(failed.append(new Uint8Array(1))).rejects.toBeInstanceOf(LocalCapacityError);
    await failed.dispose(() => lease.release());
    expect(disk.rm).toHaveBeenCalledOnce();
  });

  it("reads short spilled slices directly into the result in order", async () => {
    const { lease } = setup();
    const block = 64 * 1024;
    const body = Uint8Array.from({ length: block + 33 }, (_, index) => index % 251);
    const store = new ByteStore(lease, { hotBytes: 0 });
    disk.write.mockImplementation(async (_bytes, _offset, length) => ({ bytesWritten: length }));
    disk.read.mockImplementation(
      async (target: Uint8Array, offset: number, length: number, position: number) => {
        const bytesRead = position === 0 ? 31 : length;
        target.set(body.subarray(position, position + bytesRead), offset);
        return { bytesRead };
      }
    );
    try {
      await store.append(body);
      const result = await store.arrayBuffer();
      expect(disk.read.mock.calls.map(([, , length, position]) => [length, position])).toEqual([
        [block, 0],
        [block, 31],
        [2, block + 31],
      ]);
      for (const [target, , length] of disk.read.mock.calls) {
        expect(target.buffer).toBe(result);
        expect(target.byteLength).toBe(length);
      }
      expect(Buffer.from(result).equals(body)).toBe(true);
    } finally {
      await store.dispose(() => lease.release());
    }
  });

  it("rejects unexpected EOF while reading a spilled body", async () => {
    const { lease } = setup();
    const store = new ByteStore(lease, { hotBytes: 0 });
    disk.write.mockResolvedValue({ bytesWritten: 2 });
    disk.read.mockResolvedValueOnce({ bytesRead: 1 }).mockResolvedValueOnce({ bytesRead: 0 });
    try {
      await store.append(new Uint8Array(2));
      await expect(store.arrayBuffer()).rejects.toThrow("Unexpected EOF in body store");
    } finally {
      await store.dispose(() => lease.release());
    }
  });

  it.each(["timeout", "abort"])(
    "%s stops materializing a spill but keeps its leases until the read settles",
    async (mode) => {
      vi.useFakeTimers();
      const block = 64 * 1024;
      const bodySize = block + 1;
      const { governor, lease } = setup(STORE_SCRATCH_BYTES + bodySize);
      const controller = new AbortController();
      const reason = new Error("Request canceled");
      const store = new ByteStore(lease, {
        hotBytes: 0,
        signal: controller.signal,
        ioTimeoutMs: 20,
      });
      disk.write.mockImplementation(async (_bytes, _offset, length) => ({ bytesWritten: length }));
      await store.append(new Uint8Array(bodySize));
      await store.releaseMemoryForAdmission();
      expect(governor.snapshot().usedBytes).toBe(0);
      const materialized = governor.tryLease(STORE_SCRATCH_BYTES + bodySize)!;
      materialized.shrinkTo(bodySize);
      store.restoreMemoryAfterAdmission();
      const release = () => {
        materialized.release();
        lease.release();
      };
      const read = Promise.withResolvers<{ bytesRead: number }>();
      disk.read.mockReturnValue(read.promise);
      const buffer = store.arrayBuffer();
      const rejected =
        mode === "timeout"
          ? expect(buffer).rejects.toBeInstanceOf(LocalCapacityError)
          : expect(buffer).rejects.toBe(reason);
      try {
        await vi.advanceTimersByTimeAsync(0);
        expect(disk.read).toHaveBeenCalledOnce();
        if (mode === "timeout") await vi.advanceTimersByTimeAsync(20);
        else controller.abort(reason);
        await rejected;
        await store.dispose(release);
        expect(governor.snapshot().usedBytes).toBe(STORE_SCRATCH_BYTES + bodySize);
        expect(disk.close).not.toHaveBeenCalled();
        read.resolve({ bytesRead: block });
        await vi.advanceTimersByTimeAsync(0);
        expect(disk.read).toHaveBeenCalledOnce();
        expect(disk.close).toHaveBeenCalledOnce();
        expect(governor.snapshot().usedBytes).toBe(0);
      } finally {
        read.resolve({ bytesRead: block });
        await store.dispose(release);
      }
    }
  );

  it("does not return a spilled body when disposed during its last read", async () => {
    const { governor, lease } = setup();
    const store = new ByteStore(lease, { hotBytes: 0 });
    const started = Promise.withResolvers<void>();
    const read = Promise.withResolvers<{ bytesRead: number }>();
    disk.write.mockResolvedValue({ bytesWritten: 1 });
    disk.read.mockImplementation(() => {
      started.resolve();
      return read.promise;
    });
    await store.append(new Uint8Array(1));
    const rejected = expect(store.arrayBuffer()).rejects.toBeInstanceOf(LocalCapacityError);
    await started.promise;
    const disposed = store.dispose(() => lease.release());
    try {
      expect(disk.close).not.toHaveBeenCalled();
      expect(governor.snapshot().usedBytes).toBe(STORE_SCRATCH_BYTES);
    } finally {
      read.resolve({ bytesRead: 1 });
      await disposed;
    }
    await rejected;
    expect(disk.close).toHaveBeenCalledOnce();
    expect(governor.snapshot().usedBytes).toBe(0);
  });

  it("门控失败立即返回，慢磁盘清理完成前保留额度", async () => {
    vi.useFakeTimers();
    const { governor, lease } = setup();
    let finish!: () => void;
    disk.close.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        })
    );
    disk.write.mockImplementation(async (_bytes, _offset, length) => ({ bytesWritten: length }));
    const reader = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"busy"}}\n\n'
          )
        );
        controller.close();
      },
    }).getReader();
    let result: Awaited<ReturnType<typeof runStreamContentGate>> | undefined;
    const pending = runStreamContentGate(reader, {
      family: "anthropic",
      providerId: 7,
      providerName: "test-provider",
      prebufferEventCap: 64,
      prebufferByteCap: 256 * 1024,
      prebufferLease: lease,
    }).then((value) => {
      result = value;
    });
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(result).toMatchObject({ committed: false, error: { gateReason: "gate_error" } });
      expect(disk.close).toHaveBeenCalledOnce();
      expect(governor.snapshot().usedBytes).toBe(STORE_SCRATCH_BYTES);
      expect(disk.rm).not.toHaveBeenCalled();
    } finally {
      finish?.();
      await vi.advanceTimersByTimeAsync(0);
      await pending;
      reader.releaseLock();
    }
    expect(disk.rm).toHaveBeenCalledOnce();
    expect(governor.snapshot().usedBytes).toBe(0);
  });

  it("删除失败保留实际磁盘额度，后台重试成功后恰好归还一次", async () => {
    vi.useFakeTimers();
    const { lease } = setup();
    const before = { ...getSpoolBudget() };
    disk.write.mockResolvedValue({ bytesWritten: 100 });
    disk.rm.mockRejectedValueOnce(new Error("temporary filesystem error"));
    const store = new ByteStore(lease);
    await store.append(new Uint8Array(100));
    await expect(store.dispose(() => lease.release())).rejects.toThrow(
      "temporary filesystem error"
    );
    expect(getSpoolBudget()).toMatchObject({ bytes: before.bytes + 100, files: before.files + 1 });
    await vi.advanceTimersByTimeAsync(1000);
    expect(getSpoolBudget()).toEqual(before);
    await store.dispose();
    expect(disk.rm).toHaveBeenCalledTimes(2);
    expect(disk.close).toHaveBeenCalledOnce();
  });

  it("32 个 worker 分摊同一可用磁盘的 10%，不能各自占用 10%", async () => {
    vi.stubEnv("CCH_MULTICORE_WORKER_COUNT", "32");
    const { lease } = setup();
    disk.statfs.mockResolvedValue({ type: 0, bavail: 32000, bsize: 1 });
    disk.write.mockResolvedValue({ bytesWritten: 100 });
    const store = new ByteStore(lease);
    try {
      await store.append(new Uint8Array(100));
      await expect(store.append(new Uint8Array(1))).rejects.toBeInstanceOf(LocalCapacityError);
    } finally {
      await store.dispose(() => lease.release());
    }
  });

  it("同一 tmpfs 暂存目录仅警告一次并指出配置修复方式", async () => {
    const { lease } = setup();
    disk.statfs.mockResolvedValue({ type: 0x01021994, bavail: 1000, bsize: 4096 });
    for (let i = 0; i < 2; i++) {
      const store = new ByteStore(lease, { directory: "C:/cch-test-spool/warn-once" });
      await expect(store.append(new Uint8Array(1))).rejects.toBeInstanceOf(LocalCapacityError);
      await store.dispose();
    }
    lease.release();
    expect(logger.warn).toHaveBeenCalledOnce();
    expect(logger.warn).toHaveBeenCalledWith(
      "memory_spool_unavailable",
      expect.objectContaining({
        reason: "tmpfs_or_ramfs",
        action: expect.stringContaining("CCH_MEMORY_SPILL_DIR"),
      })
    );
  });
});

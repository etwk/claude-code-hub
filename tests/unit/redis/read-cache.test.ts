import type Redis from "ioredis";
import { afterEach, expect, it, vi } from "vitest";
import { getRedisClient } from "@/lib/redis/client";
import { createRedisReadCache } from "@/lib/redis/read-cache";

vi.mock("@/lib/redis/client", () => ({ getRedisClient: vi.fn() }));
vi.mock("@/lib/logger", () => ({ logger: { warn: vi.fn() } }));

const options = { name: "dashboard", ttlSeconds: 30, lockSeconds: 5 };
const key = "dashboard:test";

afterEach(() => vi.useRealTimers());

it.each(["no client", "Redis command error", "Redis command timeout"])(
  "shares one DB load over 25 concurrent calls despite %s",
  async (failure) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const evalCommand = vi.fn();
    if (failure === "no client") {
      vi.mocked(getRedisClient).mockReturnValue(null);
    } else {
      vi.mocked(getRedisClient).mockReturnValue({ eval: evalCommand } as unknown as Redis);
      if (failure === "Redis command error")
        evalCommand.mockRejectedValue(new Error("unavailable"));
      else evalCommand.mockReturnValue(Promise.withResolvers<never>().promise);
    }
    const cache = createRedisReadCache<string>(options);
    const db = Promise.withResolvers<string>();
    const load = vi.fn().mockReturnValue(db.promise);
    const results = Promise.all(Array.from({ length: 25 }, () => cache.get(key, load)));

    await vi.advanceTimersByTimeAsync(1_200);
    expect(load).toHaveBeenCalledTimes(1);
    db.resolve("loaded");
    await expect(results).resolves.toEqual(Array(25).fill("loaded"));
    expect(evalCommand).toHaveBeenCalledTimes(failure === "no client" ? 0 : 1);
  }
);

it("propagates the original DB rejection to all callers and does not retain it", async () => {
  const cache = createRedisReadCache<string>(options);
  const problem = new Error("DB unavailable");
  const evalCommand = vi
    .fn()
    .mockResolvedValueOnce(["owner", "first-owner"])
    .mockResolvedValueOnce(1)
    .mockResolvedValueOnce(["owner", "second-owner"])
    .mockResolvedValueOnce(1);
  vi.mocked(getRedisClient).mockReturnValue({ eval: evalCommand } as unknown as Redis);
  const db = Promise.withResolvers<string>();
  const load = vi.fn().mockReturnValueOnce(db.promise).mockResolvedValueOnce("recovered");
  const reads = Promise.allSettled(Array.from({ length: 10 }, () => cache.get(key, load)));
  db.reject(problem);

  await expect(reads).resolves.toEqual(Array(10).fill({ status: "rejected", reason: problem }));
  expect(load).toHaveBeenCalledTimes(1);
  await expect(cache.get(key, load)).resolves.toBe("recovered");
  expect(load).toHaveBeenCalledTimes(2);
});

it("returns a successful load to all callers when cache publication and lease cleanup fail", async () => {
  const cache = createRedisReadCache<string>(options);
  const evalCommand = vi
    .fn()
    .mockResolvedValueOnce(["owner", "lease"])
    .mockRejectedValue(new Error("Redis write failed"));
  vi.mocked(getRedisClient).mockReturnValue({ eval: evalCommand } as unknown as Redis);
  const load = vi.fn().mockResolvedValue("good result");

  await expect(Promise.all([cache.get(key, load), cache.get(key, load)])).resolves.toEqual([
    "good result",
    "good result",
  ]);
  expect(load).toHaveBeenCalledTimes(1);
  await expect(cache.get(key, load)).resolves.toBe("good result");
  expect(load).toHaveBeenCalledTimes(2);
});

it("does not hold a successful DB result past the write and cleanup budgets", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const cache = createRedisReadCache<string>(options);
  const evalCommand = vi
    .fn()
    .mockResolvedValueOnce(["owner", "lease"])
    .mockReturnValue(Promise.withResolvers<never>().promise);
  vi.mocked(getRedisClient).mockReturnValue({ eval: evalCommand } as unknown as Redis);
  const load = vi.fn().mockResolvedValue("good result");
  const read = cache.get(key, load);

  await vi.advanceTimersByTimeAsync(2_000);
  await expect(read).resolves.toBe("good result");
  expect(load).toHaveBeenCalledTimes(1);
});

it("does not read the previous Redis generation during a local invalidation", async () => {
  const fence = Promise.withResolvers<number>();
  const evalCommand = vi
    .fn()
    .mockReturnValueOnce(fence.promise)
    .mockResolvedValueOnce(["hit", '"fresh"']);
  vi.mocked(getRedisClient).mockReturnValue({ eval: evalCommand } as unknown as Redis);
  const cache = createRedisReadCache<string>(options);
  const invalidation = cache.invalidate();
  const load = vi.fn();
  const result = cache.get(key, load);
  await Promise.resolve();
  expect(evalCommand).toHaveBeenCalledTimes(1);
  fence.resolve(1);
  await invalidation;
  await expect(result).resolves.toBe("fresh");
  expect(load).not.toHaveBeenCalled();
});

it("uses bounded backoff, then fails open without publishing an unowned result", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  const evalCommand = vi.fn().mockResolvedValue(["wait", ""]);
  vi.mocked(getRedisClient).mockReturnValue({ eval: evalCommand } as unknown as Redis);
  const cache = createRedisReadCache<string>(options);
  const load = vi.fn().mockResolvedValue("loaded directly");
  const read = cache.get(key, load);

  await vi.advanceTimersByTimeAsync(4_999);
  expect(load).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1_100);
  await expect(read).resolves.toBe("loaded directly");
  expect(load).toHaveBeenCalledTimes(1);
  expect(evalCommand.mock.calls.length).toBeLessThan(30);
  expect(evalCommand.mock.calls.every((args) => args.at(-1) === options.lockSeconds)).toBe(true);
});

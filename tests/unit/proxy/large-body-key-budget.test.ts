// @vitest-environment node
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { access, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { Context } from "hono";
import Redis from "ioredis";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ProxyAuthenticator } from "@/app/v1/_lib/proxy/auth-guard";
import { ProxySession } from "@/app/v1/_lib/proxy/session";
import { LocalCapacityError } from "@/lib/memory/governor";
import { admitLargeBodyForKey } from "@/lib/memory/large-body-key-budget";
import {
  retainCurrentRequestMemory,
  withRequestMemoryLifetime,
} from "@/lib/memory/request-lifetime";
import type { ApiKeyAuthOutcome } from "@/repository/key";

const MIB = 1024 * 1024;
const { config, redisClient, resolveKey } = vi.hoisted(() => ({
  config: { CCH_LARGE_BODY_KEY_BUDGET_BYTES: undefined as number | undefined, REDIS_URL: "" },
  redisClient: vi.fn(),
  resolveKey: vi.fn(),
}));

vi.mock(import("@/lib/config/env.schema"), async (importOriginal) => {
  const original = await importOriginal();
  return { ...original, getEnvConfig: () => ({ ...original.getEnvConfig(), ...config }) };
});
vi.mock(import("@/lib/redis/client"), async (importOriginal) => ({
  ...(await importOriginal()),
  getRedisClient: redisClient,
}));
vi.mock(import("@/repository/key"), async (importOriginal) => ({
  ...(await importOriginal()),
  resolveApiKeyAuthOutcome: resolveKey,
}));
vi.mock(import("@/lib/ip"), async (importOriginal) => ({
  ...(await importOriginal()),
  getClientIpWithFreshSettings: async () => "192.0.2.1",
}));

beforeEach(() => {
  config.CCH_LARGE_BODY_KEY_BUDGET_BYTES = MIB;
  config.REDIS_URL = "";
  vi.stubEnv("CCH_MEMORY_COORDINATED", undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

function hold(key: number, bytes: number, signal?: AbortSignal): Promise<Response> {
  return withRequestMemoryLifetime(async () => {
    await admitLargeBodyForKey(key, bytes, signal);
    return new Response(new ReadableStream());
  }, signal);
}

describe("large decoded request bodies per authenticated key", () => {
  it("leaves large requests alone when unset, even if coordinated Redis is unavailable", async () => {
    vi.stubEnv("CCH_MEMORY_COORDINATED", "1");
    config.REDIS_URL = "redis://not-used.example";
    config.CCH_LARGE_BODY_KEY_BUDGET_BYTES = undefined;
    const responses = await Promise.all([hold(1, MIB), hold(1, MIB)]);
    expect(responses.map(({ status }) => status)).toEqual([200, 200]);
    await Promise.all(responses.map((response) => response.body!.cancel()));
  });

  it("adds exact inclusive-threshold bytes, isolates keys, and holds until the last owner", async () => {
    config.CCH_LARGE_BODY_KEY_BUDGET_BYTES = 2 * MIB + 4;
    let releaseBackground!: () => void;
    const first = await withRequestMemoryLifetime(async () => {
      await admitLargeBodyForKey(2, MIB + 5);
      releaseBackground = retainCurrentRequestMemory("test-background");
      return new Response(new ReadableStream());
    });
    const small = await hold(2, MIB - 1);
    const other = await hold(3, 2 * MIB + 4);
    await expect(hold(2, MIB)).rejects.toBeInstanceOf(LocalCapacityError);
    await first.body!.cancel();
    await expect(hold(2, MIB)).rejects.toBeInstanceOf(LocalCapacityError);
    releaseBackground();
    const next = await hold(2, MIB);
    await Promise.all([small, other, next].map((response) => response.body!.cancel()));
  });

  it("uses decompressed bytes at trusted auth, not compressed length or characters", async () => {
    const decoded = Buffer.from(JSON.stringify({ model: "fixture", input: "é".repeat(MIB / 2) }));
    const compressed = gzipSync(decoded);
    config.CCH_LARGE_BODY_KEY_BUDGET_BYTES = decoded.byteLength;
    resolveKey.mockImplementation(async (apiKey) => {
      if (apiKey === "not-an-account") return { ok: false, reason: "not_found" };
      return {
        ok: true,
        key: { id: 4, name: "caller" },
        user: { id: 1, name: "caller", isEnabled: true, expiresAt: null },
      } as ApiKeyAuthOutcome;
    });
    const send = (apiKey: string) => {
      const request = new Request("http://localhost/v1/responses", {
        method: "POST",
        body: new Uint8Array(compressed),
        headers: {
          "x-api-key": apiKey,
          "content-type": "application/json",
          "content-encoding": "gzip",
          "content-length": String(compressed.byteLength),
        },
      });
      return withRequestMemoryLifetime(async () => {
        const session = await ProxySession.fromContext(new Context(request));
        return (await ProxyAuthenticator.ensure(session)) ?? new Response(new ReadableStream());
      }, request.signal);
    };
    const first = await send("valid-key");
    // Both aliases resolve to the same trusted key id, not separate wire-key allowances.
    await expect(send("other-credential-form")).rejects.toBeInstanceOf(LocalCapacityError);
    const invalid = await send("not-an-account");
    expect(invalid.status).toBe(401);
    await invalid.body!.cancel();
    await first.body!.cancel();
    const next = await send("valid-key");
    await next.body!.cancel();
  });

  it("admits a new burst after a previous consumer releases its Redis lease", async () => {
    config.REDIS_URL = "redis://configured.example";
    config.CCH_LARGE_BODY_KEY_BUDGET_BYTES = 4 * MIB;
    const pending = Promise.withResolvers<void>();
    let used = 0;
    redisClient.mockReturnValue({
      eval(_script: string, _keyCount: number, _key: string, action: string, member: string) {
        const bytes = Number.parseInt(member, 10);
        if (action === "release") used -= bytes;
        else if (bytes + used > 4 * MIB) {
          pending.resolve();
          return Promise.resolve(0);
        } else used += bytes;
        return Promise.resolve(1);
      },
    });
    const previous = await hold(7, 4 * MIB);
    const next = hold(7, MIB);
    await pending.promise;
    expect(used).toBe(4 * MIB);
    await previous.body!.cancel();
    const admitted = await next;
    expect(used).toBe(MIB);
    await admitted.body!.cancel();
    expect(used).toBe(0);
  });

  it("bounds parked bytes across keys and releases that allowance on cancellation", async () => {
    config.REDIS_URL = "redis://configured.example";
    config.CCH_LARGE_BODY_KEY_BUDGET_BYTES = 96 * MIB;
    const acquire = vi.fn(async () => 0);
    redisClient.mockReturnValue({ eval: acquire });
    const abort = new AbortController();
    const queued = hold(7, 32 * MIB, abort.signal);
    const reason = new Error("caller cancelled");
    const rejected = expect(queued).rejects.toBe(reason);
    await expect(hold(8, MIB)).rejects.toBeInstanceOf(LocalCapacityError);
    abort.abort(reason);
    await rejected;
    acquire.mockResolvedValueOnce(0).mockResolvedValueOnce(1);
    const replacement = await hold(8, 32 * MIB);
    await replacement.body!.cancel();
  });

  it("fails closed rather than splitting the budget when the configured Redis is unreachable", async () => {
    config.REDIS_URL = "redis://unavailable.example";
    redisClient.mockReturnValue({ eval: vi.fn().mockRejectedValue(new Error("unavailable")) });
    await expect(hold(5, MIB)).rejects.toBeInstanceOf(LocalCapacityError);
    const small = await hold(5, MIB - 1);
    expect(small.status).toBe(200);
    await small.body!.cancel();
  });

  it("allows retry after cancelling a Redis acquisition before its reply", async () => {
    config.REDIS_URL = "redis://configured.example";
    const reply = Promise.withResolvers<number>();
    let used = false;
    redisClient.mockReturnValue({
      eval(_script: string, _keyCount: number, _key: string, operation: string) {
        if (operation === "release") {
          used = false;
          return Promise.resolve(1);
        }
        if (used) return Promise.resolve(0);
        used = true;
        return reply.promise;
      },
    });
    const abort = new AbortController();
    const pending = hold(6, MIB, abort.signal);
    abort.abort();
    await expect(pending).rejects.toBe(abort.signal.reason);
    reply.resolve(1);
    const retry = await hold(6, MIB);
    await retry.body!.cancel();
  });
});

const hasRedisServer =
  spawnSync("redis-server", ["--version"], { stdio: "ignore", timeout: 1_000 }).status === 0;

it.skipIf(!hasRedisServer)(
  "shares capacity across workers and renews only live Redis leases",
  async () => {
    const directory = await mkdtemp(join(tmpdir(), "cch-key-budget-"));
    const socket = join(directory, "redis.sock");
    const server = spawn(
      "redis-server",
      ["--port", "0", "--unixsocket", socket, "--save", "", "--appendonly", "no"],
      { stdio: "ignore" }
    );
    const exited = once(server, "exit");
    const clients: Redis[] = [];
    try {
      await vi.waitFor(() => access(socket), { timeout: 2_000 });
      clients.push(new Redis({ path: socket }), new Redis({ path: socket }));
      const [a, b] = clients;
      await Promise.all(clients.map((client) => client.ping()));
      config.REDIS_URL = "redis://configured.example";
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      redisClient.mockReturnValueOnce(a).mockReturnValue(b);

      const results = await Promise.allSettled([hold(7, MIB), hold(7, MIB)]);
      const winner = results.find((result) => result.status === "fulfilled");
      const refused = results.find((result) => result.status === "rejected");
      expect(refused?.reason).toBeInstanceOf(LocalCapacityError);
      if (!winner) throw new Error("Expected a Redis admission winner");
      const owner = results[0] === winner ? a : b;
      const [key] = await owner.keys("cch:large-body-key:v1:*");
      const [member] = await owner.zrange(key, 0, -1);
      const [seconds, micros] = await owner.time();
      const shortExpiry = Number(seconds) * 1000 + Math.floor(Number(micros) / 1000) + 10_000;
      await owner.zadd(key, shortExpiry, member);
      await vi.advanceTimersByTimeAsync(15_000);
      expect(Number(await owner.zscore(key, member))).toBeGreaterThan(shortExpiry);

      // Model an abandoned/expired lease without waiting the full TTL in wall time.
      await owner.zadd(key, 1, member);
      const replacement = await hold(7, MIB);
      await vi.advanceTimersByTimeAsync(15_000);
      await winner.value.body!.cancel();
      await expect(hold(7, MIB)).rejects.toBeInstanceOf(LocalCapacityError);
      await replacement.body!.cancel();
      expect(await b.exists(key)).toBe(0);
    } finally {
      vi.useRealTimers();
      for (const client of clients) client.disconnect();
      server.kill();
      await exited;
      await rm(directory, { recursive: true, force: true });
    }
  }
);

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { logger } from "@/lib/logger";
import { RedisKVStore } from "@/lib/redis/redis-kv-store";

const setexMock = vi.fn();
const getMock = vi.fn();
const mgetMock = vi.fn();
const delMock = vi.fn();
const evalMock = vi.fn();

function createMockRedis(status = "ready", supportsMget = true) {
  return {
    status,
    setex: setexMock,
    get: getMock,
    mget: supportsMget ? mgetMock : undefined,
    del: delMock,
    eval: evalMock,
  };
}

vi.mock("@/lib/logger", () => ({
  logger: {
    error: vi.fn(),
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock("@/lib/redis/client", () => ({
  getRedisClient: vi.fn(),
}));

vi.mock("server-only", () => ({}));

describe("RedisKVStore", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function createStore<T>(options?: { status?: string; supportsMget?: boolean }) {
    const redis = createMockRedis(options?.status, options?.supportsMget);
    return {
      store: new RedisKVStore<T>({
        prefix: "test:",
        defaultTtlSeconds: 60,
        redisClient: redis,
      }),
      redis,
    };
  }

  describe("set", () => {
    it("stores value with SETEX and default TTL", async () => {
      const { store } = createStore<{ name: string }>();
      setexMock.mockResolvedValue("OK");

      const result = await store.set("key1", { name: "alice" });

      expect(result).toBe(true);
      expect(setexMock).toHaveBeenCalledWith("test:key1", 60, JSON.stringify({ name: "alice" }));
    });

    it("uses custom TTL when provided", async () => {
      const { store } = createStore<string>();
      setexMock.mockResolvedValue("OK");

      await store.set("key2", "value", 30);

      expect(setexMock).toHaveBeenCalledWith("test:key2", 30, JSON.stringify("value"));
    });

    it("returns false when Redis is not ready", async () => {
      const { store } = createStore<string>({ status: "connecting" });

      const result = await store.set("key3", "value");

      expect(result).toBe(false);
      expect(setexMock).not.toHaveBeenCalled();
    });

    it("returns false when SETEX throws", async () => {
      const { store } = createStore<string>();
      setexMock.mockRejectedValue(new Error("Redis write error"));

      const result = await store.set("key4", "value");

      expect(result).toBe(false);
    });
  });

  describe("get", () => {
    it("retrieves and deserializes stored value", async () => {
      const { store } = createStore<{ count: number }>();
      getMock.mockResolvedValue(JSON.stringify({ count: 42 }));

      const result = await store.get("key1");

      expect(result).toEqual({ count: 42 });
      expect(getMock).toHaveBeenCalledWith("test:key1");
    });

    it("returns null for missing key", async () => {
      const { store } = createStore<string>();
      getMock.mockResolvedValue(null);

      const result = await store.get("missing");

      expect(result).toBeNull();
    });

    it("returns null when Redis is not ready", async () => {
      const { store } = createStore<string>({ status: "connecting" });

      const result = await store.get("key1");

      expect(result).toBeNull();
      expect(getMock).not.toHaveBeenCalled();
    });

    it("returns null when GET throws", async () => {
      const { store } = createStore<string>();
      getMock.mockRejectedValue(new Error("Redis read error"));

      const result = await store.get("key1");

      expect(result).toBeNull();
    });

    it("returns null when stored value is malformed JSON", async () => {
      const { store } = createStore<{ count: number }>();
      getMock.mockResolvedValue("not-valid-json");

      const result = await store.get("corrupted");

      expect(result).toBeNull();
    });
  });

  describe("getMany", () => {
    it("parses each prefixed result independently and keeps valid falsy values", async () => {
      const { store } = createStore<number>();
      mgetMock.mockResolvedValue([null, "invalid JSON", "0", "null", "42"]);

      await expect(store.getMany(["missing", "invalid", "zero", "null", "valid"])).resolves.toEqual(
        new Map([
          ["zero", 0],
          ["valid", 42],
        ])
      );
      expect(mgetMock).toHaveBeenCalledExactlyOnceWith(
        "test:missing",
        "test:invalid",
        "test:zero",
        "test:null",
        "test:valid"
      );
      expect(getMock).not.toHaveBeenCalled();
      expect(logger.error).toHaveBeenCalledExactlyOnceWith(
        "[RedisKVStore] Failed to get",
        expect.objectContaining({ prefix: "test:", key: "invalid" })
      );
    });

    it("skips Redis for empty input or a client that is not ready", async () => {
      const { store } = createStore<string>();
      const { store: connecting } = createStore<string>({ status: "connecting" });

      await expect(store.getMany([])).resolves.toEqual(new Map());
      await expect(connecting.getMany(["key"])).resolves.toEqual(new Map());
      expect(mgetMock).not.toHaveBeenCalled();
      expect(getMock).not.toHaveBeenCalled();
    });

    it("still reads with a client without MGET", async () => {
      const { store } = createStore<string>({ supportsMget: false });
      getMock.mockResolvedValue('"compatibility"');

      await expect(store.getMany(["key"])).resolves.toEqual(new Map([["key", "compatibility"]]));
      expect(getMock).toHaveBeenCalledExactlyOnceWith("test:key");
    });

    it.each([
      "CROSSSLOT Keys in request don't hash to the same slot",
      "ERR unknown command 'mget'",
      "NOPERM this user has no permissions to run the 'mget' command",
    ])("preserves per-key fallback results when MGET fails with %s", async (message) => {
      const { store } = createStore<string>();
      mgetMock.mockRejectedValueOnce(new Error(message));
      getMock.mockRejectedValueOnce(new Error("Redis read error")).mockResolvedValueOnce('"value"');

      await expect(store.getMany(["failure", "valid"])).resolves.toEqual(
        new Map([["valid", "value"]])
      );
      expect(mgetMock).toHaveBeenCalledExactlyOnceWith("test:failure", "test:valid");
      expect(getMock).toHaveBeenNthCalledWith(1, "test:failure");
      expect(getMock).toHaveBeenNthCalledWith(2, "test:valid");
    });

    it("does not fan out GETs when Redis times out", async () => {
      const { store } = createStore<string>();
      mgetMock.mockRejectedValueOnce(new Error("Command timed out"));

      await expect(store.getMany(["first", "second"])).resolves.toEqual(new Map());
      expect(getMock).not.toHaveBeenCalled();
    });
  });

  describe("getAndDelete", () => {
    it("atomically retrieves and deletes key via Lua script", async () => {
      const { store } = createStore<{ id: string }>();
      evalMock.mockResolvedValue(JSON.stringify({ id: "abc" }));

      const result = await store.getAndDelete("key1");

      expect(result).toEqual({ id: "abc" });
      expect(evalMock).toHaveBeenCalledWith(expect.any(String), 1, "test:key1");
    });

    it("returns null for missing key", async () => {
      const { store } = createStore<string>();
      evalMock.mockResolvedValue(null);

      const result = await store.getAndDelete("missing");

      expect(result).toBeNull();
    });

    it("returns null when Redis is not ready", async () => {
      const { store } = createStore<string>({ status: "end" });

      const result = await store.getAndDelete("key1");

      expect(result).toBeNull();
    });

    it("returns null when eval throws", async () => {
      const { store } = createStore<string>();
      evalMock.mockRejectedValue(new Error("Redis eval error"));

      const result = await store.getAndDelete("key1");

      expect(result).toBeNull();
    });

    it("returns null when stored value is malformed JSON", async () => {
      const { store } = createStore<{ count: number }>();
      evalMock.mockResolvedValue("{invalid json...");

      const result = await store.getAndDelete("corrupted-key");

      expect(result).toBeNull();
    });
  });

  describe("delete", () => {
    it("deletes key and returns true when key existed", async () => {
      const { store } = createStore<string>();
      delMock.mockResolvedValue(1);

      const result = await store.delete("key1");

      expect(result).toBe(true);
      expect(delMock).toHaveBeenCalledWith("test:key1");
    });

    it("returns false when key did not exist", async () => {
      const { store } = createStore<string>();
      delMock.mockResolvedValue(0);

      const result = await store.delete("missing");

      expect(result).toBe(false);
    });

    it("returns false when Redis is not ready", async () => {
      const { store } = createStore<string>({ status: "connecting" });

      const result = await store.delete("key1");

      expect(result).toBe(false);
    });

    it("returns false when DEL throws", async () => {
      const { store } = createStore<string>();
      delMock.mockRejectedValue(new Error("Redis delete error"));

      const result = await store.delete("key1");

      expect(result).toBe(false);
    });
  });

  describe("key prefixing", () => {
    it("prepends prefix to all operations", async () => {
      const { store } = createStore<string>();
      setexMock.mockResolvedValue("OK");
      getMock.mockResolvedValue(null);
      delMock.mockResolvedValue(0);

      await store.set("mykey", "val");
      await store.get("mykey");
      await store.delete("mykey");

      expect(setexMock).toHaveBeenCalledWith("test:mykey", expect.any(Number), expect.any(String));
      expect(getMock).toHaveBeenCalledWith("test:mykey");
      expect(delMock).toHaveBeenCalledWith("test:mykey");
    });
  });

  describe("injected client", () => {
    it("returns null for all ops when injected client is null", async () => {
      const store = new RedisKVStore<string>({
        prefix: "test:",
        defaultTtlSeconds: 60,
        redisClient: null,
      });

      expect(await store.set("k", "v")).toBe(false);
      expect(await store.get("k")).toBeNull();
      expect(await store.getMany(["k"])).toEqual(new Map());
      expect(await store.getAndDelete("k")).toBeNull();
      expect(await store.delete("k")).toBe(false);
    });
  });
});

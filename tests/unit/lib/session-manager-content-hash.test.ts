import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

let redisClientRef: {
  status: string;
  get: ReturnType<typeof vi.fn>;
  setex: ReturnType<typeof vi.fn>;
  pipeline: ReturnType<typeof vi.fn>;
};
let values: Map<string, string>;
let ttls: Map<string, number>;

const bindingMocks = vi.hoisted(() => ({
  mutateLegacySessionBindingSafely: vi.fn(),
  readOrReconcileSessionBinding: vi.fn(),
}));

vi.mock("server-only", () => ({}));

vi.mock("@/lib/logger", () => ({
  logger: {
    debug: vi.fn(),
    error: vi.fn(),
    info: vi.fn(),
    trace: vi.fn(),
    warn: vi.fn(),
  },
}));

vi.mock("@/lib/redis", () => ({
  getRedisClient: () => redisClientRef,
}));

vi.mock("@/lib/redis/session-binding", () => ({
  ...bindingMocks,
  getVersionedBindingCapabilityState: () => "available",
}));

vi.mock("@/lib/session-tracker", () => ({
  SessionTracker: {
    getConcurrentCount: vi.fn(async () => 0),
  },
}));

import { RawJsonBody } from "@/app/v1/_lib/proxy/raw-json-model";
import { logger } from "@/lib/logger";
import { SessionManager } from "@/lib/session-manager";

const MESSAGES = [{ role: "user", content: "identical tenant-sensitive prompt" }];

function contentHash(): string {
  const hash = SessionManager.calculateMessagesHash(MESSAGES);
  if (!hash) throw new Error("Expected test messages to produce a content hash");
  return hash;
}

function tenantHashKey(keyId: number): string {
  return `hash:${keyId}:${contentHash()}:session`;
}

function legacyHashKey(): string {
  return `hash:${contentHash()}:session`;
}

beforeEach(() => {
  vi.clearAllMocks();
  values = new Map<string, string>();
  ttls = new Map<string, number>();

  const createPipeline = () => {
    const operations: Array<() => void> = [];
    const pipeline = {
      setex: vi.fn((key: string, ttlSeconds: number, value: string) => {
        operations.push(() => {
          values.set(key, value);
          ttls.set(key, ttlSeconds);
        });
        return pipeline;
      }),
      expire: vi.fn((key: string, ttlSeconds: number) => {
        operations.push(() => {
          if (values.has(key)) ttls.set(key, ttlSeconds);
        });
        return pipeline;
      }),
      set: vi.fn((key: string, value: string, _ex: "EX", ttlSeconds: number, _nx: "NX") => {
        operations.push(() => {
          if (values.has(key)) return;
          values.set(key, value);
          ttls.set(key, ttlSeconds);
        });
        return pipeline;
      }),
      exec: vi.fn(async () => {
        for (const operation of operations) operation();
        return operations.map(() => [null, "OK"]);
      }),
    };
    return pipeline;
  };

  redisClientRef = {
    status: "ready",
    get: vi.fn(async (key: string) => values.get(key) ?? null),
    setex: vi.fn(async (key: string, _ttlSeconds: number, value: string) => {
      values.set(key, value);
      return "OK";
    }),
    pipeline: vi.fn(createPipeline),
  };

  bindingMocks.readOrReconcileSessionBinding.mockImplementation(
    async ({ sessionId, keyId }: { sessionId: string; keyId: number }) => {
      values.set(`session:${sessionId}:key`, keyId.toString());
      return {
        status: "ok",
        source: "created",
        snapshot: {
          sessionId,
          keyId,
          providerId: null,
          generation: `generation-${keyId}`,
        },
        legacyFallbackAllowed: false,
      };
    }
  );
});

describe("SessionManager.calculateMessagesHash", () => {
  it("hashes byte-backed content and text without fully decoding either field", () => {
    const large = '\ufeff"\\\n\u0000漢😀'.repeat(4_200);
    const first = `${large}\ud800`;
    const prefix = `${"p".repeat(98)}\ud83d`;
    const left = `\ude00${large}\ud83d`;
    const right = `\ude00${large}\ud800`;
    const last = "\udc00tail\ud800";
    const messages = [
      { content: first },
      {
        content: [
          { type: "text", text: prefix },
          { type: "text", text: left },
          { type: "image_url", text: large },
          { type: "text", text: "" },
          { type: "text", text: null },
          { type: "text", text: right },
        ],
      },
      { content: last },
      { content: large },
    ];
    const json = JSON.stringify({ messages });
    const raw = RawJsonBody.fromChat(new TextEncoder().encode(json), {
      check() {},
      reserve() {
        throw new Error("Unexpected full chat string decode");
      },
    });
    if (!raw) throw new Error("Expected a byte-backed chat body");

    const joined = [first, prefix + left + right, last].join("|");
    const hash = createHash("sha256").update(joined, "utf8").digest("hex").slice(0, 16);
    expect(SessionManager.calculateMessagesHash(raw.message().messages)).toBe(hash);
    expect(vi.mocked(logger.trace).mock.calls).toEqual([
      ["SessionManager: Message content (string)", { index: 0, preview: first.slice(0, 100) }],
      ["SessionManager: Message content (array)", { index: 1, preview: prefix + left[0] }],
      ["SessionManager: Message content (string)", { index: 2, preview: last }],
      ["SessionManager: Calculated hash", { hash, messageCount: 3, totalChars: joined.length }],
    ]);
    expect(SessionManager.calculateMessagesHash(JSON.parse(json).messages)).toBe(hash);
  });

  it.each([
    { name: "non-array input", messages: null, joined: null },
    { name: "an empty message list", messages: [], joined: null },
    { name: "a single empty contribution", messages: [{ content: [] }], joined: "" },
    {
      name: "no valid content in the first three messages",
      messages: [null, { content: 0 }, { content: {} }, { content: "ignored" }],
      joined: null,
    },
    {
      name: "empty string and array content around a skipped message",
      messages: [{ content: "" }, { content: false }, { content: [] }, { content: "ignored" }],
      joined: "|",
    },
    {
      name: "text part join coercion",
      messages: [
        {
          content: [
            null,
            { type: "text", text: 0 },
            { type: "text", text: false },
            { type: "text", text: null },
            { type: "text" },
            { type: "text", text: ["a", null, ["b", "c"]] },
            { type: "text", text: {} },
            { type: "image_url", text: "ignored" },
          ],
        },
        { content: "end" },
      ],
      joined: "0falsea,,b,c[object Object]|end",
    },
  ])("preserves the legacy hash for $name", ({ messages, joined }) => {
    const hash =
      joined === null
        ? null
        : createHash("sha256").update(joined, "utf8").digest("hex").slice(0, 16);
    expect(SessionManager.calculateMessagesHash(messages)).toBe(hash);
  });
});

describe("SessionManager content-hash mapping tenant isolation", () => {
  it("并发短请求也保留客户端明确提供的 Session ID", async () => {
    const clientSessionId = "client-stable-session-id";

    await expect(
      SessionManager.getOrCreateSessionId(101, [{ role: "user", content: "next" }], clientSessionId)
    ).resolves.toBe(clientSessionId);
  });

  it("does not share a generated Session between API keys with identical content", async () => {
    const first = await SessionManager.getOrCreateSessionId(101, MESSAGES, null);
    await vi.waitFor(() => expect(values.get(tenantHashKey(101))).toBe(first));

    const second = await SessionManager.getOrCreateSessionId(202, MESSAGES, null);
    await vi.waitFor(() => expect(values.get(tenantHashKey(202))).toBe(second));

    expect(second).not.toBe(first);
    expect(values.has(legacyHashKey())).toBe(false);
  });

  it("continues to reuse the tenant-scoped mapping for the same API key", async () => {
    const first = await SessionManager.getOrCreateSessionId(101, MESSAGES, null);
    await vi.waitFor(() => expect(values.get(tenantHashKey(101))).toBe(first));

    bindingMocks.readOrReconcileSessionBinding.mockClear();
    const second = await SessionManager.getOrCreateSessionId(101, MESSAGES, null);

    expect(second).toBe(first);
    expect(bindingMocks.readOrReconcileSessionBinding).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: first, keyId: 101 })
    );
  });

  it("restores the mapping with a full TTL even if it expires right after being read", async () => {
    const first = await SessionManager.getOrCreateSessionId(101, MESSAGES, null);
    await vi.waitFor(() => expect(values.get(tenantHashKey(101))).toBe(first));

    redisClientRef.get.mockImplementation(async (key: string) => {
      const value = values.get(key) ?? null;
      if (key === tenantHashKey(101)) {
        values.delete(key);
        ttls.delete(key);
      }
      return value;
    });

    await expect(SessionManager.getOrCreateSessionId(101, MESSAGES, null)).resolves.toBe(first);

    expect(values.get(tenantHashKey(101))).toBe(first);
    expect(ttls.get(tenantHashKey(101))).toBe(300);
  });

  it("does not overwrite a mapping replaced by a concurrent request while renewing", async () => {
    const first = await SessionManager.getOrCreateSessionId(101, MESSAGES, null);
    await vi.waitFor(() => expect(values.get(tenantHashKey(101))).toBe(first));

    redisClientRef.get.mockImplementation(async (key: string) => {
      const value = values.get(key) ?? null;
      if (key === tenantHashKey(101)) {
        values.set(key, "sess_concurrent_replacement");
        ttls.set(key, 1);
      }
      return value;
    });

    await expect(SessionManager.getOrCreateSessionId(101, MESSAGES, null)).resolves.toBe(first);

    expect(values.get(tenantHashKey(101))).toBe("sess_concurrent_replacement");
    expect(ttls.get(tenantHashKey(101))).toBe(300);
  });

  it.each([
    ["matching", "101"],
    ["foreign", "202"],
    ["missing", null],
  ])("never reads or imports an unscoped legacy mapping with a %s owner", async (_case, owner) => {
    const legacySessionId = `legacy-${_case}-owner-session`;
    values.set(legacyHashKey(), legacySessionId);
    if (owner !== null) values.set(`session:${legacySessionId}:key`, owner);

    const result = await SessionManager.getOrCreateSessionId(101, MESSAGES, null);

    expect(result).not.toBe(legacySessionId);
    await vi.waitFor(() => expect(values.get(tenantHashKey(101))).toBe(result));
    expect(redisClientRef.get).not.toHaveBeenCalledWith(legacyHashKey());
    expect(values.get(legacyHashKey())).toBe(legacySessionId);
    expect(values.get(`session:${legacySessionId}:key`)).toBe(owner ?? undefined);
  });

  it.each([
    ["missing", null],
    ["foreign", "202"],
    ["corrupt", "not-a-key-id"],
  ])("rejects a tenant-scoped mapping with a %s owner", async (_case, owner) => {
    const staleSessionId = `scoped-${_case}-owner-session`;
    values.set(tenantHashKey(101), staleSessionId);
    if (owner !== null) values.set(`session:${staleSessionId}:key`, owner);

    const result = await SessionManager.getOrCreateSessionId(101, MESSAGES, null);

    expect(result).not.toBe(staleSessionId);
    await vi.waitFor(() => expect(values.get(tenantHashKey(101))).toBe(result));
    expect(values.get(`session:${staleSessionId}:key`)).toBe(owner ?? undefined);
  });

  it("rejects a tenant-scoped mapping when canonical reconciliation fails", async () => {
    const staleSessionId = "scoped-conflicting-binding-session";
    values.set(tenantHashKey(101), staleSessionId);
    values.set(`session:${staleSessionId}:key`, "101");
    bindingMocks.readOrReconcileSessionBinding.mockResolvedValueOnce({
      status: "conflict",
      reason: "mirror_mismatch",
      legacyFallbackAllowed: false,
    });

    const result = await SessionManager.getOrCreateSessionId(101, MESSAGES, null);

    expect(result).not.toBe(staleSessionId);
    await vi.waitFor(() => expect(values.get(tenantHashKey(101))).toBe(result));
  });

  it("does not publish a tenant-scoped mapping when binding initialization fails", async () => {
    bindingMocks.readOrReconcileSessionBinding.mockResolvedValueOnce({
      status: "conflict",
      reason: "foreign_owner",
      legacyFallbackAllowed: false,
    });

    await SessionManager.getOrCreateSessionId(101, MESSAGES, null);

    await vi.waitFor(() => {
      expect(bindingMocks.readOrReconcileSessionBinding).toHaveBeenCalledTimes(1);
    });
    expect(values.has(tenantHashKey(101))).toBe(false);
    expect(redisClientRef.pipeline).not.toHaveBeenCalled();
  });
});

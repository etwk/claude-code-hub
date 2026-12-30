import { beforeEach, describe, expect, it, vi } from "vitest";
import { getUsageLogsBatch } from "@/actions/usage-logs";
import type { LiveChainSnapshot } from "@/lib/redis/live-chain-store";
import type { RoutingTraceV1 } from "@/types/routing-trace";

const { findUsageLogsBatch, getRedisClient, get, mget } = vi.hoisted(() => ({
  findUsageLogsBatch: vi.fn(),
  getRedisClient: vi.fn(),
  get: vi.fn(),
  mget: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/auth", () => ({ getSession: async () => ({ user: { role: "admin" } }) }));
vi.mock("@/lib/logger", () => ({ logger: { error: vi.fn() } }));
vi.mock("@/lib/redis/client", () => ({ getRedisClient }));
vi.mock("@/lib/utils/timezone", () => ({ resolveSystemTimezone: async () => "UTC" }));
vi.mock("@/repository/usage-logs", () => ({
  findUsageLogsBatch,
  getUsedEndpoints: vi.fn(),
  getUsedModels: vi.fn(),
  getUsedStatusCodes: vi.fn(),
}));

const trace: RoutingTraceV1 = {
  version: 1,
  mode: "discovery",
  startedAt: 100,
  updatedAt: 200,
  discoveryEnabled: true,
  eligible: true,
  events: [{ type: "round_started", at: 100, elapsedMs: 0, round: 1 }],
};
const snapshot: LiveChainSnapshot = {
  chain: [{ id: 1, name: "provider-a", reason: "initial_selection", timestamp: 100 }],
  phase: "provider_selected",
  updatedAt: 100,
};

function row(requestSequence: number, routingTrace: RoutingTraceV1 | null = null) {
  return { sessionId: "usage-session", requestSequence, statusCode: null, routingTrace };
}

describe("getUsageLogsBatch live enrichment", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    getRedisClient.mockReturnValue({ status: "ready", get, mget });
  });

  it("batches pending rows across both namespaces and keeps the available data for each row", async () => {
    const olderTrace = { ...trace, updatedAt: 110, events: [] };
    const finalized = { ...row(5), statusCode: 200 };
    const missingSequence = { ...row(6), requestSequence: null };
    findUsageLogsBatch.mockResolvedValue({
      logs: [row(1, olderTrace), row(2), row(3), row(3), row(4), finalized, missingSequence],
      nextCursor: null,
      hasMore: false,
    });
    const rawValues: Record<string, string> = {
      "cch:live-chain:usage-session:1": JSON.stringify(snapshot),
      "cch:live-routing-trace:usage-session:1": "invalid JSON",
      "cch:live-chain:usage-session:2": "invalid JSON",
      "cch:live-routing-trace:usage-session:2": JSON.stringify(trace),
      "cch:live-chain:usage-session:3": JSON.stringify({ ...snapshot, routingTrace: olderTrace }),
      "cch:live-routing-trace:usage-session:3": JSON.stringify(trace),
    };
    mget.mockImplementation(async (...keys: string[]) => keys.map((key) => rawValues[key] ?? null));

    const result = await getUsageLogsBatch({ limit: 7 });

    const merged = {
      ...row(3, trace),
      _liveChain: { ...snapshot, phase: "discovery_racing", routingTrace: trace },
    };
    expect(result).toMatchObject({
      ok: true,
      data: {
        logs: [
          { ...row(1, olderTrace), _liveChain: { ...snapshot, routingTrace: null } },
          {
            ...row(2, trace),
            _liveChain: {
              chain: [],
              phase: "discovery_racing",
              updatedAt: trace.updatedAt,
              routingTrace: trace,
            },
          },
          merged,
          merged,
          row(4),
          finalized,
          missingSequence,
        ],
      },
    });
    if (!result.ok) throw new Error(result.error);
    for (const log of result.data.logs.slice(4)) {
      expect(log).not.toHaveProperty("_liveChain");
    }
    expect(mget).toHaveBeenCalledTimes(2);
    expect(mget).toHaveBeenCalledWith(
      ...[1, 2, 3, 4].map((sequence) => `cch:live-chain:usage-session:${sequence}`)
    );
    expect(mget).toHaveBeenCalledWith(
      ...[1, 2, 3, 4].map((sequence) => `cch:live-routing-trace:usage-session:${sequence}`)
    );
    expect(get).not.toHaveBeenCalled();
  });

  it("returns the persisted page unchanged when Redis is unavailable", async () => {
    getRedisClient.mockReturnValue(null);
    const page = { logs: [row(1, trace)], nextCursor: null, hasMore: false };
    findUsageLogsBatch.mockResolvedValue(page);

    await expect(getUsageLogsBatch({ limit: 1 })).resolves.toEqual({
      ok: true,
      data: { ...page, logs: [row(1, trace)] },
    });
    expect(mget).not.toHaveBeenCalled();
    expect(get).not.toHaveBeenCalled();
  });
});
